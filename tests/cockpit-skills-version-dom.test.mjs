import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { skillCatalogVersionKey, skillsSnapshotVersionKey } from '../desktop/src/cockpit.ts';
import { setComposerSelection, setComposerValue } from '../desktop/src/ui/composer-editor.ts';

const counts = total => ({ total, enabled: total, disabled: 0, errors: 0, shadowed: 0 });
const engineStatus = (engine, skillVersion) => ({
  engine, routeKind: 'official', routeLabel: 'Claude Max', quotaState: 'unsupported', modelCount: 1,
  ...(skillVersion ? { skillVersion } : {}),
});

test('skill catalog version keys ignore engine order, match between poll and snapshot, and stay undefined for old cores', () => {
  assert.equal(skillCatalogVersionKey(undefined), undefined);
  assert.equal(skillCatalogVersionKey([engineStatus('claude-code')]), undefined, 'old cores report no versions, so nothing refreshes automatically');
  const key = skillCatalogVersionKey([engineStatus('codex', 'bbb'), engineStatus('claude-code', 'aaa')]);
  assert.equal(key, 'claude-code:aaa|codex:bbb');
  assert.equal(skillCatalogVersionKey([engineStatus('claude-code', 'aaa'), engineStatus('codex', 'bbb')]), key);
  assert.equal(skillsSnapshotVersionKey({
    projects: [], diagnostics: [], skills: [],
    engines: { 'claude-code': { skillVersion: 'aaa', counts: counts(0) }, codex: { skillVersion: 'bbb', counts: counts(0) }, agy: { counts: counts(0) } },
  }), key, 'skills page snapshot uses the same key format as the cockpit poll');
});

test('cockpit DOM: skills page and / popover follow the core skill catalog version without extra requests or flicker', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-skills-version.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  const skill = (id, name, description) => ({
    id, engine: 'claude-code', name, description, scope: 'user',
    originPath: `/home/.claude/skills/${name}`, resolvedPath: `/home/.claude/skills/${name}`, entryFilePath: `/home/.claude/skills/${name}/SKILL.md`,
    isSymlink: false, enabled: true, hiddenInMenu: false, toggleCapability: 'cockpit_session',
  });
  // 模拟核心：技能列表与目录版本一起变化
  const core = { version: 'v1', skills: [skill('keep', 'keep-me', 'Stays installed'), skill('gone', 'gstack-review', 'Uninstalled later')] };
  const cockpitSnapshot = () => ({
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [{ id: 'claude', name: 'Claude', engine: 'claude-code', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] }],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{ ...engineStatus('claude-code', core.version), skillCount: core.skills.length, skillErrorCount: 0 }],
    items: [],
  });
  const skillsSnapshot = () => ({
    projects: [{ id: 'p', name: '偃师' }],
    selectedProjectId: 'p',
    engines: { 'claude-code': { skillVersion: core.version, counts: counts(core.skills.length) }, codex: { counts: counts(0) }, agy: { counts: counts(0) } },
    skills: core.skills.map(item => ({ ...item })),
    diagnostics: [],
  });

  const calls = { skills: 0, slash: 0 };
  // 设为 Promise 时对应请求挂起，用来观察后台重拉进行中的界面
  const hold = { skills: null, slash: null };
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const path = u.pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(cockpitSnapshot());
    if (path === '/api/v1/cockpit/skills') {
      calls.skills += 1;
      const body = skillsSnapshot();
      if (hold.skills) await hold.skills;
      return Response.json(body);
    }
    if (path === '/api/v1/cockpit/skills/content') {
      const skillId = u.searchParams.get('skillId');
      return Response.json({ skillId, file: 'SKILL.md', content: `# ${skillId}`, size: 8, resolvedPath: `/home/.claude/skills/${skillId}/SKILL.md`, rootPath: `/home/.claude/skills/${skillId}` });
    }
    if (path === '/api/v1/cockpit/slash-catalog') {
      calls.slash += 1;
      const body = {
        engine: 'claude-code',
        skills: core.skills.map(({ id, name, description, scope, originPath, resolvedPath, entryFilePath }) => ({ id, name, description, scope, originPath, resolvedPath, entryFilePath })),
        commands: [],
        catalogVersion: core.version,
      };
      if (hold.slash) await hold.slash;
      return Response.json(body);
    }
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${path}`);
  };
  const holdNext = kind => {
    let release;
    hold[kind] = new Promise(resolve => { release = resolve; });
    return () => { hold[kind] = null; release(); };
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-skills-version.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, cockpitSnapshot(),
    undefined, undefined, { pollIntervalMs: 25, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  const until = async (pred, timeoutMs = 3000) => {
    const end = Date.now() + timeoutMs;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM assertion timed out'); await new Promise(r => setTimeout(r, 10)); }
  };
  const settle = ms => new Promise(r => setTimeout(r, ms));
  const skillsText = () => document.querySelector('[data-skills-workspace]')?.textContent ?? '';
  const newEditor = () => document.querySelector('[data-session-new] [data-composer-editor="new"]');
  const keepToken = () => newEditor()?.querySelector('[data-composer-skill="keep-me"]');

  await app.start();
  await until(() => document.querySelector('[data-cockpit-connection]')?.textContent === '核心已连接');

  // === `/` 浮层：会话页渲染时预取一次，版本不变时轮询不再请求 ===
  await until(() => calls.slash === 1);
  const editor = newEditor();
  editor.focus();
  setComposerValue(editor, '/keep-me ', [], { cursor: 9, forceAll: false });
  setComposerSelection(editor, 9, 9);
  editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => Boolean(keepToken()));
  await settle(150);
  assert.equal(calls.slash, 1, 'unchanged version: polls reuse the cached / catalog');

  // 版本变化：后台重拉，在途期间旧目录照常可用，输入框里的技能标记不被降级成纯文本
  const releaseSlash = holdNext('slash');
  core.version = 'v2';
  await until(() => calls.slash === 2);
  newEditor().dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await settle(80);
  assert.ok(keepToken(), 'stale catalog keeps existing skill tokens while the refetch is in flight');
  releaseSlash();
  await settle(150);
  assert.equal(calls.slash, 2, 'one / catalog refetch per version change');
  assert.ok(keepToken());

  // === 技能页：第一次打开拉一次，版本不变时来回切换不再请求 ===
  document.querySelector('[data-rail-skills]').click();
  await until(() => skillsText().includes('gstack-review'));
  assert.equal(calls.skills, 1);
  document.querySelector('[data-rail-toggle-nav]').click();
  await settle(150);
  document.querySelector('[data-rail-skills]').click();
  await settle(80);
  assert.equal(calls.skills, 1, 'reopening with an unchanged version reuses the cached snapshot');

  // 技能页开着时核心卸载了技能：静默重拉，在途期间列表不重建、不闪「正在扫描」
  const listBefore = document.querySelector('.skills-list-pane');
  assert.ok(listBefore);
  const releaseSkills = holdNext('skills');
  core.skills = core.skills.filter(item => item.id !== 'gone');
  core.version = 'v3';
  await until(() => calls.skills === 2);
  await settle(80);
  assert.equal(document.querySelector('.skills-list-pane'), listBefore, 'silent refetch must not rebuild the list while pending');
  assert.ok(skillsText().includes('gstack-review'));
  assert.equal(skillsText().includes('正在扫描'), false);
  releaseSkills();
  await until(() => !skillsText().includes('gstack-review'));
  assert.ok(skillsText().includes('keep-me'));
  await settle(150);
  assert.equal(calls.skills, 2, 'one snapshot refetch per version change');

  // 技能页没开时版本变化：不请求；下次打开时先显示旧列表，再静默换成新列表
  document.querySelector('[data-rail-toggle-nav]').click();
  core.skills = [...core.skills, skill('fresh', 'fresh-skill', 'Installed while away')];
  core.version = 'v4';
  await settle(150);
  assert.equal(calls.skills, 2, 'no snapshot request while the skills page is closed');
  document.querySelector('[data-rail-skills]').click();
  await until(() => skillsText().includes('fresh-skill'));
  assert.equal(calls.skills, 3);

  // 回到会话页：卸载的技能从 `/` 目录消失后，输入框里对应的标记才降级为纯文本
  document.querySelector('[data-rail-toggle-nav]').click();
  await until(() => Boolean(keepToken()));
  core.skills = core.skills.filter(item => item.id !== 'keep');
  core.version = 'v5';
  await until(() => !keepToken());
  assert.match(newEditor().textContent, /\/keep-me/);
});
