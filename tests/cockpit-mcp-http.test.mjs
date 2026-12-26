import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { LocalMcpCatalog } from '../src/task-center/session-mcp.ts';
import { checkDeviceRouteAccess } from '../src/task-center/device-route-policy.ts';
import {
  CockpitMcpMutationResultSchema,
  CockpitMcpSnapshotSchema,
  CockpitSlashCatalogSchema,
  HealthResponseSchema,
  buildOpenApiDocument,
} from '../src/task-center/api-contract.ts';

test('device-route-policy: enforces fail-closed admin-only across all /api/v1/cockpit/mcps* routes', () => {
  const routes = [
    ['GET', '/api/v1/cockpit/mcps'],
    ['POST', '/api/v1/cockpit/mcps/refresh'],
    ['POST', '/api/v1/cockpit/mcps/toggle'],
    ['POST', '/api/v1/cockpit/mcps/upsert'],
    ['POST', '/api/v1/cockpit/mcps/delete'],
  ];
  for (const [method, path] of routes) {
    assert.deepEqual(checkDeviceRouteAccess({ kind: 'admin', actor: 'admin' }, method, path), { allowed: true });
    const mob = checkDeviceRouteAccess({ kind: 'device', deviceId: 'm1', scope: 'mobile_cockpit', actor: 'mobile:m1' }, method, path);
    assert.equal(mob.allowed, false);
    assert.equal(mob.status, 403);
    assert.equal(mob.code, 'DESKTOP_ONLY');
    const rem = checkDeviceRouteAccess({ kind: 'device', deviceId: 'd1', scope: 'remote_desktop', actor: 'desktop:d1' }, method, path);
    assert.equal(rem.allowed, false);
    assert.equal(rem.status, 403);
    assert.equal(rem.code, 'HOST_ADMIN_ONLY');
  }
});

test('OpenAPI spec exposes all 5 MCP management endpoints and health mcpManagement capability', () => {
  const doc = buildOpenApiDocument();
  for (const p of [
    '/api/v1/cockpit/mcps',
    '/api/v1/cockpit/mcps/refresh',
    '/api/v1/cockpit/mcps/toggle',
    '/api/v1/cockpit/mcps/upsert',
    '/api/v1/cockpit/mcps/delete',
  ]) {
    assert.ok(doc.paths[p], `Missing OpenAPI path: ${p}`);
  }
  assert.ok(doc.components.schemas.CockpitMcpSnapshot);
  assert.ok(doc.components.schemas.CockpitMcpMutationResult);
});

test('HTTP E2E: admin MCP CRUD/toggle/409 conflict & strict 403 isolation for mobile_cockpit and remote_desktop', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-http-e2e-'));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(repo, { recursive: true });

  const SECRET = 'HTTP_E2E_SECRET_TOKEN_XYZ99';
  writeFileSync(join(home, '.codex', 'config.toml'), [
    '# keep top comment',
    '[mcp_servers.c7]',
    'command = "npx"',
    'args = ["-y", "@upstash/context7-mcp"]',
    'enabled = true',
    '',
    '[mcp_servers.c7.env]',
    `TOKEN = "${SECRET}"`,
    '',
  ].join('\n'));
  writeFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: {} }, null, 2));

  const { db, lock } = openDatabase(join(root, 'center.sqlite'), 'mcp-http-test');
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();

  // Create mobile_cockpit and remote_desktop device tokens via pairing challenge
  const mobChallenge = tokens.createPairingChallenge({ scope: 'mobile_cockpit' });
  const mobDevice = tokens.redeemPairingChallenge({ code: mobChallenge.code, deviceName: 'iPhone', platform: 'ios', scope: 'mobile_cockpit' });
  const remChallenge = tokens.createPairingChallenge({ scope: 'remote_desktop' });
  const remDevice = tokens.redeemPairingChallenge({ code: remChallenge.code, deviceName: 'MacAir', platform: 'macos', scope: 'remote_desktop' });

  const mcpCatalog = new LocalMcpCatalog({ env: { HOME: home } });
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: [{
      id: 'p1',
      name: 'Demo',
      provider: 'github',
      repo: 'local/demo',
      repoId: 'local:demo',
      defaultBranch: 'main',
      workspaceDir: repo,
      maxConcurrency: 1,
      trustedSources: [],
      autoApproveThreshold: 1,
      shadowMode: false,
      shadowMinCandidates: 0,
      shadowDays: 0,
    }],
    cockpit: {
      executor: { dataDir: root },
      projectId: 'p1',
      agents: [
        { id: 'local-claude', name: 'Claude', engine: 'claude-code', provider: 'anthropic', model: 'default', capabilities: ['develop'], maxConcurrency: 1 },
        { id: 'local-codex', name: 'Codex', engine: 'codex', provider: 'openai', model: 'default', capabilities: ['develop'], maxConcurrency: 1 },
        { id: 'local-agy', name: 'Antigravity', engine: 'agy', provider: 'google', model: 'default', capabilities: ['develop'], maxConcurrency: 1 },
      ],
      mcpCatalog,
    },
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    lock?.release();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const adminHeaders = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' };
  const mobHeaders = { authorization: `Bearer ${mobDevice.token}`, 'content-type': 'application/json' };
  const remHeaders = { authorization: `Bearer ${remDevice.token}`, 'content-type': 'application/json' };

  // 1. /api/v1/health exposes independent mcpManagement capability
  const health = HealthResponseSchema.parse(await (await fetch(`${baseUrl}/api/v1/health`)).json());
  assert.equal(health.capabilities?.mcpManagement, true);

  // 2. mobile_cockpit & remote_desktop blocked with 403 on ALL 5 MCP endpoints (no side effects!)
  for (const [method, path, body] of [
    ['GET', '/api/v1/cockpit/mcps', undefined],
    ['POST', '/api/v1/cockpit/mcps/refresh', '{}'],
    ['POST', '/api/v1/cockpit/mcps/toggle', JSON.stringify({ engine: 'codex', name: 'c7', enabled: false, expectedFingerprint: 'x' })],
    ['POST', '/api/v1/cockpit/mcps/upsert', JSON.stringify({ engine: 'agy', name: 'bad', expectedFingerprint: 'x', transport: 'stdio', command: 'sh' })],
    ['POST', '/api/v1/cockpit/mcps/delete', JSON.stringify({ engine: 'codex', name: 'c7', expectedFingerprint: 'x' })],
  ]) {
    const mobRes = await fetch(`${baseUrl}${path}`, { method, headers: mobHeaders, ...(body ? { body } : {}) });
    assert.equal(mobRes.status, 403, `mobile_cockpit should be blocked on ${method} ${path}`);
    assert.equal((await mobRes.json()).code, 'DESKTOP_ONLY');

    const remRes = await fetch(`${baseUrl}${path}`, { method, headers: remHeaders, ...(body ? { body } : {}) });
    assert.equal(remRes.status, 403, `remote_desktop should be blocked on ${method} ${path}`);
    assert.equal((await remRes.json()).code, 'HOST_ADMIN_ONLY');
  }

  // 3. Admin GET /api/v1/cockpit/mcps returns redacted snapshot validated against Zod schema
  const getRes = await fetch(`${baseUrl}/api/v1/cockpit/mcps`, { headers: adminHeaders });
  assert.equal(getRes.status, 200);
  const rawText = await getRes.text();
  assert.equal(rawText.includes(SECRET), false, 'HTTP response must never echo raw secrets');
  const snap = CockpitMcpSnapshotSchema.parse(JSON.parse(rawText));
  const c7 = snap.servers.find(s => s.engine === 'codex' && s.name === 'c7');
  assert.ok(c7);
  assert.equal(c7.enabled, true);

  // 4. Admin POST /toggle updates Codex config.toml and returns fresh snapshot
  const toggleRes = await fetch(`${baseUrl}/api/v1/cockpit/mcps/toggle`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ engine: 'codex', name: 'c7', enabled: false, expectedFingerprint: c7.configFingerprint }),
  });
  assert.equal(toggleRes.status, 200);
  const toggled = CockpitMcpMutationResultSchema.parse(await toggleRes.json());
  assert.equal(toggled.result.server?.enabled, false);
  assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), /# keep top comment/);

  // 5. Stale fingerprint returns sanitized 409 conflict
  const conflictRes = await fetch(`${baseUrl}/api/v1/cockpit/mcps/toggle`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ engine: 'codex', name: 'c7', enabled: true, expectedFingerprint: c7.configFingerprint }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictText = await conflictRes.text();
  assert.equal(conflictText.includes(SECRET), false, '409 error must never leak file secrets');

  // 6. Admin POST /upsert + /delete on Antigravity (P1-R08: omitting mode must fail 400)
  const agySummary = toggled.snapshot.engines.find(e => e.engine === 'agy');
  const missingModeRes = await fetch(`${baseUrl}/api/v1/cockpit/mcps/upsert`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      engine: 'agy',
      name: 'fs-local',
      expectedFingerprint: agySummary.userConfigFingerprint,
      transport: 'stdio',
      command: 'npx',
    }),
  });
  assert.equal(missingModeRes.status, 400, 'upsert omitting mode must be rejected 400');

  const upsertRes = await fetch(`${baseUrl}/api/v1/cockpit/mcps/upsert`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      engine: 'agy',
      name: 'fs-local',
      mode: 'create',
      expectedFingerprint: agySummary.userConfigFingerprint,
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
      env: [{ key: 'API_KEY', action: 'replace', value: SECRET }],
    }),
  });
  assert.equal(upsertRes.status, 200);
  const upsertText = await upsertRes.text();
  assert.equal(upsertText.includes(SECRET), false);
  const upserted = CockpitMcpMutationResultSchema.parse(JSON.parse(upsertText));
  assert.ok(upserted.snapshot.servers.some(s => s.engine === 'agy' && s.name === 'fs-local'));

  const delRes = await fetch(`${baseUrl}/api/v1/cockpit/mcps/delete`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      engine: 'agy',
      name: 'fs-local',
      expectedFingerprint: upserted.result.fingerprint,
    }),
  });
  assert.equal(delRes.status, 200);
  const deleted = CockpitMcpMutationResultSchema.parse(await delRes.json());
  assert.equal(deleted.snapshot.servers.some(s => s.engine === 'agy' && s.name === 'fs-local'), false);

  // 7. P2-02: Snapshot includes all 33 built-in presets (including cursor even on 3-agent cold start)
  assert.ok(deleted.snapshot.engines.length >= 33, `expected >= 33 presets in snapshot, got ${deleted.snapshot.engines.length}`);
  assert.ok(deleted.snapshot.engines.some(e => e.engine === 'cursor'));

  // 8. P1-11: Invalid projectId fails 404 BEFORE mutating config file on disk
  const beforeInvalidProj = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
  const latestC7 = deleted.snapshot.servers.find(s => s.engine === 'codex' && s.name === 'c7');
  const badProjRes = await fetch(`${baseUrl}/api/v1/cockpit/mcps/toggle`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      engine: 'codex',
      name: 'c7',
      enabled: true,
      expectedFingerprint: latestC7.configFingerprint,
      projectId: 'non-existent-project-id',
    }),
  });
  assert.equal(badProjRes.status, 404);
  const badProjBody = await badProjRes.json();
  assert.equal(badProjBody.code, 'MCP_PROJECT_NOT_FOUND');
  assert.equal(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), beforeInvalidProj, 'invalid projectId must fail before writing disk');

  // 9. P2-01 (Round 3): Zod .strict() unrecognized key must return 400 without echoing raw unknown key name
  const UNKNOWN_KEY = 'SYNTH_SECRET_UNKNOWN_FIELD_9911';
  const strictRes = await fetch(`${baseUrl}/api/v1/cockpit/mcps/upsert`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      engine: 'agy',
      name: 'strict-check',
      mode: 'create',
      expectedFingerprint: deleted.snapshot.engines.find(e => e.engine === 'agy').userConfigFingerprint,
      transport: 'stdio',
      command: 'npx',
      [UNKNOWN_KEY]: 'bad',
    }),
  });
  assert.equal(strictRes.status, 400);
  const strictText = await strictRes.text();
  assert.equal(strictText.includes(UNKNOWN_KEY), false, '400 response must not echo unrecognized key name');

  // 10. P2-03: CockpitSlashCatalogSchema validates non-3-engine (cursor) slash catalog cleanly
  const slashCheck = CockpitSlashCatalogSchema.safeParse({
    engine: 'cursor',
    skills: [],
    commands: [],
    catalogVersion: 'v1',
  });
  assert.equal(slashCheck.success, true);
});
