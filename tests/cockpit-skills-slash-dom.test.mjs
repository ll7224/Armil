import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  buildSlashSections,
  detectSlashTrigger,
  extractMatchedSkills,
  parseLeadingNativeCommand,
  removeSkillToken,
  segmentTextWithSkills,
} from '../desktop/src/slash.ts';
import {
  getComposerSelection,
  readComposerValue,
  setComposerSelection,
  setComposerValue,
} from '../desktop/src/ui/composer-editor.ts';

test('slash pure helpers: trigger detection, multi-slash path dismissal, direct submenus, multi-skill extraction, and ranking', () => {
  // 行首与行内触发、大小写不敏感
  assert.deepEqual(detectSlashTrigger('/', 1), { start: 0, end: 1, rawQuery: '', atLineStart: true });
  assert.deepEqual(detectSlashTrigger('/MODEL', 6), { start: 0, end: 6, rawQuery: 'MODEL', atLineStart: true });
  assert.deepEqual(detectSlashTrigger('请用 /gri', 7), { start: 3, end: 7, rawQuery: 'gri', atLineStart: false });

  // 行首带空格参数直接下钻子菜单
  const directModel = detectSlashTrigger('/model opus', 11);
  assert.equal(directModel?.directSubmenu?.kind, 'model');
  assert.equal(directModel?.directSubmenu?.filter, 'opus');
  const directMode = detectSlashTrigger('/MODE auto', 10);
  assert.equal(directMode?.directSubmenu?.kind, 'mode');
  assert.equal(directMode?.directSubmenu?.filter, 'auto');

  // 文件路径与 URL 多重 `/` 自动关闭补全
  assert.equal(detectSlashTrigger('/Users/Apple/code', 17), undefined);
  assert.equal(detectSlashTrigger('看看 /api/v1/cockpit', 18), undefined);
  assert.equal(detectSlashTrigger('http://example.com/a', 20), undefined);

  // 多 Skill 提取与移除，未知 /xxx 不匹配不报错
  const skills = [
    { id: '1', name: 'grill-me', description: 'Grill', scope: 'project', originPath: '/p/grill-me', resolvedPath: '/p/grill-me', entryFilePath: '/p/grill-me/SKILL.md', overridesGlobal: true },
    { id: '2', name: 'impeccable', description: 'UI polish', scope: 'user', originPath: '/u/impeccable', resolvedPath: '/u/impeccable', entryFilePath: '/u/impeccable/SKILL.md' },
  ];
  const matched = extractMatchedSkills('/grill-me /unknown-cmd /impeccable 帮我优化设置页', skills);
  assert.deepEqual(matched.map(s => s.name), ['grill-me', 'impeccable']);
  assert.equal(removeSkillToken('/grill-me /impeccable 帮我优化', 'grill-me'), '/impeccable 帮我优化');

  // 行内切分：支持多 Skill、中文标点、避开路径与未知词，且在光标位于词尾时暂不提前折叠
  const segmented = segmentTextWithSkills('请用 /grill-me，再跑 /impeccable 看看 /Users/Apple/code /unknown', skills);
  assert.deepEqual(
    segmented.map(seg => seg.kind === 'skill' ? `skill:${seg.skill.name}` : `text:${seg.text}`),
    ['text:请用 ', 'skill:grill-me', 'text:，再跑 ', 'skill:impeccable', 'text: 看看 /Users/Apple/code /unknown'],
  );
  const deferred = segmentTextWithSkills('/grill-me', skills, { activeCursor: 9 });
  assert.deepEqual(deferred.map(seg => seg.kind), ['text'], 'does not prematurely fold token while cursor is still editing it');
  const committed = segmentTextWithSkills('/grill-me ', skills, { activeCursor: 10 });
  assert.deepEqual(committed.map(seg => seg.kind), ['skill', 'text'], 'folds token immediately once delimited by space');

  // 原生命令识别（仅识别 engine_native，不拦截 ui_submenu）
  const commands = [
    { name: 'model', label: '模型', description: '切换模型', category: 'ui_submenu', submenuKind: 'model', requiresActiveSession: false, blockedWhileRunning: false, isMaintenanceCommand: false, probeVerified: true },
    { name: 'compact', label: '压缩上下文', description: '压缩', category: 'engine_native', requiresActiveSession: true, blockedWhileRunning: true, isMaintenanceCommand: true, probeVerified: true },
    { name: 'review', label: '代码评审', description: '评审', category: 'engine_native', requiresActiveSession: true, blockedWhileRunning: true, isMaintenanceCommand: false, probeVerified: true },
  ];
  assert.equal(parseLeadingNativeCommand('/model opus', commands), undefined);
  assert.deepEqual(parseLeadingNativeCommand('/review base:main', commands), { command: commands[2], args: 'base:main' });
  assert.deepEqual(parseLeadingNativeCommand('/compact', commands), { command: commands[1] });

  // 排序：行内不显示命令；运行中 blockedWhileRunning 置灰；子序列 gm 命中 grill-me
  const inlineSections = buildSlashSections({
    catalog: { engine: 'claude-code', skills, commands, catalogVersion: 'v1' },
    query: '',
    atLineStart: false,
    running: false,
    canEditModel: true,
    canEditEffort: true,
    canEditPermission: true,
  });
  assert.equal(inlineSections.some(s => s.id === 'commands'), false);
  assert.equal(inlineSections[0].id, 'project');

  const runningSections = buildSlashSections({
    catalog: { engine: 'claude-code', skills, commands, catalogVersion: 'v1' },
    query: 'com',
    atLineStart: true,
    running: true,
    canEditModel: true,
    canEditEffort: true,
    canEditPermission: true,
  });
  assert.equal(runningSections[0].items[0].disabled, true);
  assert.match(runningSections[0].items[0].disabledReason ?? '', /等待当前轮结束/);

  const fuzzySections = buildSlashSections({
    catalog: { engine: 'claude-code', skills, commands, catalogVersion: 'v1' },
    query: 'gm',
    atLineStart: true,
    running: false,
    canEditModel: true,
    canEditEffort: true,
    canEditPermission: true,
  });
  assert.equal(fuzzySections[0].items[0].name, 'grill-me');
});

test('cockpit DOM: persistent global controls in Skills workspace, /MODEL -> effort drill-down & recent models, skill chips, and /compact command', async t => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'http://cockpit-skills.invalid/' });
  const originals = new Map(['window', 'document', 'FormData', 'AbortController', 'fetch', 'localStorage'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    FormData: dom.window.FormData,
    AbortController: dom.window.AbortController,
    localStorage: dom.window.localStorage,
  });

  const skillsSnapshot = {
    projects: [{ id: 'p', name: '偃师' }],
    selectedProjectId: 'p',
    engines: {
      'claude-code': { probedAt: new Date().toISOString(), counts: { total: 2, enabled: 2, disabled: 0, errors: 0, shadowed: 0 } },
      codex: { probedAt: new Date().toISOString(), counts: { total: 1, enabled: 1, disabled: 0, errors: 0, shadowed: 0 } },
      agy: { probedAt: new Date().toISOString(), counts: { total: 1, enabled: 1, disabled: 0, errors: 1, shadowed: 0 } },
    },
    skills: [
      {
        id: 'claude-grill',
        engine: 'claude-code',
        name: 'grill-me',
        description: 'Relentlessly grill a plan',
        scope: 'project',
        originPath: '/repo/.claude/skills/grill-me',
        resolvedPath: '/repo/.claude/skills/grill-me',
        entryFilePath: '/repo/.claude/skills/grill-me/SKILL.md',
        isSymlink: false,
        enabled: true,
        hiddenInMenu: false,
        toggleCapability: 'cockpit_session',
        extraFiles: [{ relativePath: 'references/checklist.md', kind: 'reference', size: 120 }],
      },
      {
        id: 'codex-grill',
        engine: 'codex',
        name: 'grill-me',
        description: 'Relentlessly grill a plan',
        scope: 'user',
        originPath: '/home/.codex/skills/grill-me',
        resolvedPath: '/repo/.claude/skills/grill-me',
        entryFilePath: '/repo/.claude/skills/grill-me/SKILL.md',
        isSymlink: true,
        enabled: true,
        hiddenInMenu: false,
        toggleCapability: 'native_global',
      },
      {
        id: 'agy-polish',
        engine: 'agy',
        name: 'impeccable',
        description: 'Frontend UI craft',
        scope: 'user',
        originPath: '/home/.gemini/config/skills/impeccable',
        resolvedPath: '/home/.gemini/config/skills/impeccable',
        entryFilePath: '/home/.gemini/config/skills/impeccable/SKILL.md',
        isSymlink: false,
        enabled: true,
        hiddenInMenu: false,
        toggleCapability: 'menu_hide_only',
      },
    ],
    diagnostics: [{ engine: 'agy', path: '/home/.gemini/config/skills/broken', message: '悬空软链' }],
  };

  const baseCommands = [
    { name: 'model', label: '模型', description: '切换模型与最近常用组合', category: 'ui_submenu', submenuKind: 'model', requiresActiveSession: false, blockedWhileRunning: false, isMaintenanceCommand: false, probeVerified: true },
    { name: 'effort', label: '思考强度', description: '调整推理深度', category: 'ui_submenu', submenuKind: 'effort', requiresActiveSession: false, blockedWhileRunning: false, isMaintenanceCommand: false, probeVerified: true },
    { name: 'mode', label: '权限模式', description: '切换审批档位', category: 'ui_submenu', submenuKind: 'mode', requiresActiveSession: false, blockedWhileRunning: false, isMaintenanceCommand: false, probeVerified: true },
  ];
  const sessionCommands = [
    ...baseCommands,
    { name: 'compact', label: '压缩上下文', description: '压缩当前对话历史', category: 'engine_native', requiresActiveSession: true, blockedWhileRunning: true, isMaintenanceCommand: true, probeVerified: true },
  ];

  const publishedBodies = [];
  const commandCalls = [];
  const toggleCalls = [];
  const contentCalls = [];
  const fileCalls = [];
  const modelEffortTimeline = [];

  const sessionItem = {
    workItem: { id: 'wi-session-1', projectId: 'p', title: '已有会话', goal: '/grill-me 检查方案', status: 'in_progress', template: 'session', requestedAgents: { develop: 'claude' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    stage: { id: 'st-session-1', workItemId: 'wi-session-1', capability: 'develop', status: 'claimed', agentId: 'claude', attempts: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    session: {
      stageId: 'st-session-1',
      attempt: 1,
      state: 'waiting',
      rounds: [
        {
          number: 1,
          state: 'review',
          inputs: [{ seq: 1, text: '/grill-me 检查方案', at: new Date().toISOString(), delivered: true, skills: [{ name: 'grill-me', scope: 'project' }] }],
          steps: [],
          conclusion: '已完成检查。',
        },
      ],
      systemEvents: [
        { id: 'cmd:2', seq: 2, at: new Date().toISOString(), afterRound: 1, command: 'compact', status: 'ok', summary: '已压缩上下文', detail: 'Compacted 48k -> 12k tokens' },
      ],
      pendingInputs: [],
      permissionMode: 'auto',
      canAccept: true,
      approvals: [],
      model: {
        requested: 'default',
        value: 'opus',
        switchable: true,
        options: [
          { value: 'opus', label: 'Claude Opus', source: 'cli', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
          { value: 'sonnet', label: 'Claude Sonnet', source: 'cli', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        ],
      },
      effort: { requested: 'default', value: 'high', supported: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', switchable: true },
    },
  };

  const snapshot = {
    available: true,
    project: { id: 'p', name: '偃师' },
    agents: [
      {
        id: 'claude',
        name: 'Claude',
        engine: 'claude-code',
        permissionMode: 'auto',
        models: [
          { value: 'default', label: '默认 (Claude Opus)', source: 'default', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
          { value: 'opus', label: 'Claude Opus', source: 'cli', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' },
          { value: 'sonnet', label: 'Claude Sonnet', source: 'cli', supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        ],
      },
      { id: 'codex', name: 'Codex', engine: 'codex', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
      { id: 'agy', name: 'agy', engine: 'agy', permissionMode: 'auto', models: [{ value: 'default', label: '默认', source: 'default' }] },
    ],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [
      { engine: 'claude-code', routeKind: 'official', routeLabel: 'Claude Max', quotaState: 'unsupported', modelCount: 2, skillCount: 2, skillErrorCount: 0, probedAt: new Date().toISOString() },
      { engine: 'codex', routeKind: 'official', routeLabel: 'ChatGPT Plus', quotaState: 'unsupported', modelCount: 1, skillCount: 1, skillErrorCount: 0, probedAt: new Date().toISOString() },
      { engine: 'agy', routeKind: 'official', routeLabel: 'Google AI Pro', quotaState: 'unsupported', modelCount: 1, skillCount: 1, skillErrorCount: 1, probedAt: new Date().toISOString() },
    ],
    items: [sessionItem],
  };

  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const path = u.pathname;
    if (path === '/api/v1/events') return new Response(new ReadableStream({
      start(controller) { options.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true }); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path === '/api/v1/cockpit/engines') return Response.json({
      engines: snapshot.engines.map(e => ({
        engine: e.engine,
        kind: 'native',
        displayName: e.engine === 'claude-code' ? 'Claude Code' : e.engine === 'codex' ? 'Codex' : 'Antigravity',
        enabled: true,
        installed: true,
        version: '1.0.0',
        rotationEnabled: false,
        rotationStrategy: 'priority',
        candidates: [],
        installHint: { command: '', docsUrl: '', note: '' },
        poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
        accounts: [{
          id: `host-${e.engine}`,
          engine: e.engine,
          kind: 'host_default',
          label: '本机默认',
          enabled: true,
          active: true,
          status: 'ready',
          routeKind: 'official',
          sortOrder: 0,
          secretConfigured: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }],
      })),
    });
    if (path === '/api/v1/cockpit/catalog') return Response.json({ items: [] });
    if (path === '/api/v1/cockpit/skills') return Response.json(skillsSnapshot);
    if (path === '/api/v1/cockpit/skills/refresh') return Response.json(skillsSnapshot);
    if (path === '/api/v1/cockpit/skills/content') {
      const skillId = u.searchParams.get('skillId');
      const file = u.searchParams.get('file') || 'SKILL.md';
      contentCalls.push({ skillId, file });
      return Response.json({
        skillId,
        file,
        content: file === 'SKILL.md'
          ? '# Grill Me\n\nAsk relentless questions. See [Checklist](references/checklist.md) and [Other](src/other.ts).'
          : '# Checklist\n\n- Check edge cases',
        size: 80,
        resolvedPath: `/repo/.claude/skills/grill-me/${file}`,
        rootPath: '/repo/.claude/skills/grill-me',
      });
    }
    if (path === '/api/v1/cockpit/skills/toggle') {
      const body = JSON.parse(options.body);
      toggleCalls.push(body);
      const hit = skillsSnapshot.skills.find(s => s.id === body.skillId);
      if (hit) { hit.enabled = body.enabled; hit.hiddenInMenu = !body.enabled; }
      return Response.json({ skill: hit, effectScope: hit.toggleCapability, notice: '已更新；运行中的 Claude 会话需续接或新开后对模型生效，/ 菜单已立即更新。' });
    }
    if (path === '/api/v1/cockpit/slash-catalog') {
      const scope = u.searchParams.get('scope');
      const agentId = u.searchParams.get('agentId') || 'claude';
      const engine = agentId === 'agy' ? 'agy' : agentId === 'codex' ? 'codex' : 'claude-code';
      return Response.json({
        engine,
        skills: skillsSnapshot.skills.filter(s => s.engine === engine && s.enabled).map(s => ({
          id: scope === 'session' ? `${engine}:worktree-hash-999` : s.id,
          name: s.name, description: s.description, scope: s.scope,
          originPath: s.originPath, resolvedPath: s.resolvedPath, entryFilePath: s.entryFilePath,
        })),
        commands: scope === 'session' ? sessionCommands : baseCommands,
        catalogVersion: 'v1',
      });
    }
    if (path === '/api/v1/stages/st-session-1/input' && options.method === 'POST') {
      publishedBodies.push({ kind: 'reply', ...JSON.parse(options.body) });
      return Response.json({ seq: 4 }, { status: 202 });
    }
    if (path === '/api/v1/work-items' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      publishedBodies.push(body);
      return Response.json({ id: 'wi-created' });
    }
    if (path === '/api/v1/stages/st-session-1/command' && options.method === 'POST') {
      commandCalls.push(JSON.parse(options.body));
      return Response.json({ accepted: true, seq: 3, isMaintenanceCommand: true });
    }
    if (path === '/api/v1/stages/st-session-1/model' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      modelEffortTimeline.push(`model:start:${body.model}`);
      await new Promise(r => setTimeout(r, 25));
      sessionItem.session.model.requested = body.model;
      modelEffortTimeline.push(`model:end:${body.model}`);
      return Response.json({ model: body.model, session: sessionItem.session });
    }
    if (path === '/api/v1/stages/st-session-1/effort' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      modelEffortTimeline.push(`effort:start:${body.effort}`);
      sessionItem.session.effort.requested = body.effort;
      sessionItem.session.effort.value = body.effort;
      return Response.json({ effort: body.effort, session: sessionItem.session });
    }
    if (path.startsWith('/api/v1/stages/') && path.endsWith('/file')) {
      fileCalls.push(u.searchParams.get('path'));
      return Response.json({ kind: 'text', path: 'unexpected', size: 0, content: '' });
    }
    throw new Error(`Unexpected request: ${options.method || 'GET'} ${path}`);
  };

  const { CoreClient } = await import('../desktop/src/api.ts');
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://cockpit-skills.invalid', 'token'), document.querySelector('#app'), () => {}, () => {}, snapshot,
    undefined, undefined, { pollIntervalMs: 5000, minRetryMs: 50, maxRetryMs: 100 });
  t.after(() => { app.stop(); dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });

  const until = async (pred, timeoutMs = 2000) => {
    const end = Date.now() + timeoutMs;
    while (!pred()) { if (Date.now() > end) throw new Error('DOM assertion timed out'); await new Promise(r => setTimeout(r, 10)); }
  };

  await app.start();
  await until(() => document.querySelector('[data-cockpit-connection]')?.textContent === '核心已连接');

  // === 1. 常驻左侧图标栏 → 技能管理页 ===
  const skillsRailBtn = document.querySelector('[data-rail-skills]');
  assert.ok(skillsRailBtn, 'left rail has primary Skills button');
  assert.equal(skillsRailBtn.classList.contains('has-alert'), true, 'shows alert dot when an engine has skill diagnostics');

  skillsRailBtn.click();
  await until(() => Boolean(document.querySelector('[data-skills-workspace] .skills-row')));

  // 切到技能页后，同一组全局控件移到顶栏，不能跟着列表一起消失。
  const rail = document.querySelector('aside.cockpit-sidebar');
  assert.ok(rail && !rail.hidden && rail.contains(skillsRailBtn));
  assert.match(rail.querySelector('[data-rail-toggle-nav]').getAttribute('aria-label'), /返回/);
  assert.equal(document.querySelector('[data-cockpit-body]').classList.contains('is-skills-view'), true);
  assert.equal(skillsRailBtn.classList.contains('is-active'), true);

  // 聚合矩阵渲染共享源徽标；右侧抽屉加载 SKILL.md 与附属文件
  assert.match(document.querySelector('[data-skills-workspace]').textContent, /共享源/);
  await until(() => document.querySelector('.skills-detail-body')?.textContent?.includes('Ask relentless questions'));

  // P1 #4: 记忆化校验：触发一次 cockpit 重绘后，.skills-detail-body 节点不被重建且 scrollTop 保持
  const detailBodyBefore = document.querySelector('.skills-detail-body');
  detailBodyBefore.scrollTop = 180;
  document.querySelector('[data-cockpit-theme]').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(document.querySelector('.skills-detail-body'), detailBodyBefore, 'unchanged Skills workspace must keep DOM node without clobbering selection/scroll');
  assert.equal(document.querySelector('.skills-detail-body').scrollTop, 180);

  // P2 #11: SKILL.md 内点击相对附属文件链接切换到对应标签；点击外部示例路径不触发 sessionFile
  const otherLink = [...document.querySelectorAll('[data-cockpit-skills-host] a')].find(a => a.textContent.includes('Other'));
  assert.ok(otherLink);
  otherLink.click();
  assert.equal(fileCalls.length, 0, 'non-skill file link inside SKILL.md must never call sessionFile');

  const checklistLink = [...document.querySelectorAll('[data-cockpit-skills-host] a')].find(a => a.textContent.includes('Checklist'));
  assert.ok(checklistLink);
  checklistLink.click();
  await until(() => document.querySelector('.skills-detail-body')?.textContent?.includes('Check edge cases'));
  assert.equal(fileCalls.length, 0, 'relative skill file link switches tab inside Skills drawer without calling sessionFile');

  // 切回主文件 SKILL.md
  document.querySelector('[data-skill-file=""]').click();
  await until(() => document.querySelector('.skills-detail-body')?.textContent?.includes('Ask relentless questions'));

  // 切到附属文件标签
  document.querySelector('[data-skill-file="references/checklist.md"]').click();
  await until(() => document.querySelector('.skills-detail-body')?.textContent?.includes('Check edge cases'));

  // 切换单引擎视角（agy）展示诊断与诚实生效边界说明
  document.querySelector('[data-skills-tab="agy"]').click();
  assert.match(document.querySelector('[data-skills-workspace]').textContent, /Antigravity 暂无单条原生禁用开关/);
  assert.match(document.querySelector('[data-skills-workspace]').textContent, /悬空软链/);

  // 切回全部并点击 Claude 开关
  document.querySelector('[data-skills-tab="all"]').click();
  document.querySelector('[data-skill-toggle="claude-grill"]').click();
  await until(() => Boolean(document.querySelector('.skills-notice')?.textContent?.includes('已更新')));
  assert.equal(toggleCalls.length, 1);
  assert.equal(toggleCalls[0].enabled, false);

  // 恢复启用以便后续测试 `/` Skill 选中
  document.querySelector('[data-skill-toggle="claude-grill"]').click();
  await until(() => toggleCalls.length === 2 && toggleCalls[1].enabled === true && !document.querySelector('[data-skill-toggle="claude-grill"]')?.disabled);

  // 点左侧图标栏「驾驶舱会话」返回会话页（不折叠导航栏）
  document.querySelector('[data-rail-toggle-nav]').click();
  assert.equal(document.querySelector('[data-cockpit-body]').classList.contains('is-skills-view'), false);
  assert.equal(document.querySelector('[data-cockpit-body]').classList.contains('is-nav-collapsed'), false);

  // === 2. `/MODEL` → 模型子菜单 → 思考强度子菜单 → 最近使用的模型联动 ===
  // 确认不再存在旧的附件区上方技能条（[data-composer-skills]）
  assert.equal(document.querySelector('[data-composer-skills]'), null, 'must not render skills strip above composer in attachments region');

  // P2 #13: 先打开底部权限浮层，再输入 `/` 时必须立即隐藏竞态浮层 DOM
  document.querySelector('[data-permission-toggle="new"]').click();
  assert.equal(document.querySelector('[data-permission-popover="new"]').hidden, false);

  const newEditor = document.querySelector('[data-session-new] [data-composer-editor="new"]');
  assert.ok(newEditor, 'new session composer renders inline rich editor');
  const setEditorInput = (editor, text, cursor = text.length) => {
    editor.focus();
    setComposerValue(editor, text, [], { cursor, forceAll: false });
    setComposerSelection(editor, cursor, cursor);
    editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };

  setEditorInput(newEditor, '/MODEL', 6);
  assert.equal(document.querySelector('[data-permission-popover="new"]').hidden, true, 'opening slash popover immediately hides competing permission popover DOM');

  const slashPopover = document.querySelector('[data-slash-popover]');
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('模型'));

  // P3 #16: 鼠标点击编辑区将光标移离普通 /token 时立即关闭浮层
  setEditorInput(newEditor, '/gri 后续正文', 9);
  newEditor.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(slashPopover.hidden, true, 'clicking away from slash token inside editor closes slash popover');

  // 恢复 `/MODEL` 继续走完整菜单联动
  setEditorInput(newEditor, '/MODEL', 6);
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('模型'));

  // 按 Enter 下钻到模型子菜单
  newEditor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.match(slashPopover.textContent, /可用模型/);
  assert.match(slashPopover.textContent, /Claude Opus/);

  // 选择 Claude Opus（支持多档思考强度），无缝下钻到思考强度子菜单，不误弹底部浮层
  const opusRow = [...slashPopover.querySelectorAll('[data-slash-idx]')].find(el => el.querySelector('.slash-row-title')?.textContent?.trim() === 'Claude Opus');
  assert.ok(opusRow);
  opusRow.click();
  assert.equal(slashPopover.hidden, false);
  assert.match(slashPopover.textContent, /思考强度/);
  assert.match(slashPopover.textContent, /轻度/);
  assert.match(slashPopover.textContent, /极高/);
  assert.equal(document.querySelector('[data-me-popover="new"]').hidden, true, 'bottom model/effort popover must not open simultaneously');

  // 选择「极高」(xhigh) → 联动底部胶囊、清空 `/MODEL`、关闭浮层
  const xhighRow = [...slashPopover.querySelectorAll('[data-slash-idx]')].find(el => el.textContent.includes('极高'));
  assert.ok(xhighRow);
  xhighRow.click();
  assert.equal(slashPopover.hidden, true);
  assert.equal(readComposerValue(newEditor), '');
  const modelPill = document.querySelector('[data-new-model]');
  assert.equal(modelPill.dataset.modelValue, 'opus');
  assert.equal(modelPill.dataset.effortValue, 'xhigh');

  // 再次输入 `/model ` → 顶部出现「最近使用的模型」编号 1 (Claude Opus · 极高)，按数字键 `1` 快捷选中
  setEditorInput(newEditor, '/model ', 7);
  assert.equal(slashPopover.hidden, false);
  assert.match(slashPopover.textContent, /最近使用的模型/);
  assert.match(slashPopover.textContent, /Claude Opus/);
  newEditor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '1', bubbles: true }));
  assert.equal(slashPopover.hidden, true);
  assert.equal(readComposerValue(newEditor), '');

  // `/mode` 子菜单联动底部权限胶囊
  setEditorInput(newEditor, '/mode ', 6);
  const bypassRow = [...slashPopover.querySelectorAll('[data-slash-idx]')].find(el => el.textContent.includes('全量放开'));
  assert.ok(bypassRow);
  bypassRow.click();
  assert.equal(document.querySelector('[data-permission-toggle="new"]').dataset.permissionValue, 'bypassPermissions');

  // === 3. `/grill-me` 输入框内联高亮 Skill（带通用小图标、无删除按钮、Backspace/Delete 直接删除）+ 提交携带 skills[] ===
  setEditorInput(newEditor, '/gri', 4);
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('/grill-me'));
  newEditor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(slashPopover.hidden, true);
  assert.equal(readComposerValue(newEditor), '/grill-me ');
  assert.equal(document.querySelector('[data-composer-skills]'), null, 'no separate skills strip rendered above input');

  const inlineToken = newEditor.querySelector('.composer-skill-token[data-composer-skill="grill-me"]');
  assert.ok(inlineToken, 'matched skill renders inline inside composer editor');
  assert.equal(inlineToken.contentEditable, 'false');
  assert.ok(inlineToken.querySelector('.composer-skill-icon'), 'inline skill token renders generic small skill icon before name');
  assert.equal(inlineToken.querySelector('.composer-skill-label')?.textContent, 'grill-me');
  assert.equal(inlineToken.querySelector('button'), null, 'inline skill token has no delete button');
  assert.doesNotMatch(inlineToken.textContent, /×/, 'inline skill token has no close glyph');

  // 模拟删掉尾随空格后光标紧贴技能右侧 → 按 Backspace 直接整块删除技能（与删除文字一致）
  const trailingText = inlineToken.nextSibling;
  assert.equal(trailingText?.nodeValue, ' ');
  trailingText.remove();
  setComposerSelection(newEditor, 9, 9);
  newEditor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.ok(newEditor.querySelector('.composer-skill-token[data-composer-skill="grill-me"]'), 'deleting trailing space keeps inline skill highlighted');

  // ArrowLeft / ArrowRight 平滑跨过行内技能节点
  newEditor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  assert.deepEqual(getComposerSelection(newEditor), { start: 0, end: 0 });
  newEditor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.deepEqual(getComposerSelection(newEditor), { start: 9, end: 9 });

  // 按 Backspace 删除该行内技能，随后 Cmd+Z 可撤销恢复
  const bsEvent = new dom.window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
  newEditor.dispatchEvent(bsEvent);
  assert.equal(bsEvent.defaultPrevented, true);
  assert.equal(newEditor.querySelector('.composer-skill-token'), null);
  assert.equal(readComposerValue(newEditor), '');
  assert.equal(newEditor.dataset.empty, 'true');

  newEditor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true }));
  assert.ok(newEditor.querySelector('.composer-skill-token[data-composer-skill="grill-me"]'), 'Cmd+Z restores deleted inline skill token');

  // 光标置于行内技能左侧按 Delete（正向删除）同样可直接删除
  setComposerSelection(newEditor, 0, 0);
  const delEvent = new dom.window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true });
  newEditor.dispatchEvent(delEvent);
  assert.equal(delEvent.defaultPrevented, true);
  assert.equal(readComposerValue(newEditor), '');

  // 手动输入 `/grill-me` 且光标仍在词尾时暂不折叠；输入中文逗号或空格后立即内联高亮
  setEditorInput(newEditor, '/grill-me', 9);
  assert.equal(newEditor.querySelector('.composer-skill-token'), null, 'does not fold mid-word while cursor is still at token end');
  setEditorInput(newEditor, '/grill-me，帮我看看', 14);
  assert.ok(newEditor.querySelector('.composer-skill-token[data-composer-skill="grill-me"]'), 'highlights immediately once delimited by punctuation');

  // 切换 Agent 到不含 grill-me 的 agy → 原高亮自动退回纯文本；切回 claude 后重新高亮
  const pickAgent = id => {
    document.querySelector('[data-session-new] [data-agent-toggle]').click();
    document.querySelector(`[data-agent-popover] [data-agent-pick="${id}"]`).click();
  };
  pickAgent('agy');
  await until(() => !newEditor.querySelector('.composer-skill-token[data-composer-skill="grill-me"]'));
  assert.equal(readComposerValue(newEditor), '/grill-me，帮我看看');
  pickAgent('claude');
  await until(() => Boolean(newEditor.querySelector('.composer-skill-token[data-composer-skill="grill-me"]')));

  // 粘贴纯文本 `/grill-me 帮我评审方案` → 立即内联高亮；复制选区时还原为 `/grill-me ...`
  setEditorInput(newEditor, '', 0);
  const pasteEv = Object.assign(new dom.window.Event('paste', { bubbles: true, cancelable: true }), {
    clipboardData: { files: [], items: [], getData: type => type === 'text/plain' ? '/grill-me 帮我评审方案' : '' },
  });
  newEditor.dispatchEvent(pasteEv);
  assert.equal(pasteEv.defaultPrevented, true);
  assert.ok(newEditor.querySelector('.composer-skill-token[data-composer-skill="grill-me"]'));
  assert.equal(readComposerValue(newEditor), '/grill-me 帮我评审方案');

  setComposerSelection(newEditor, 0, readComposerValue(newEditor).length);
  let copiedText = '';
  const copyEv = Object.assign(new dom.window.Event('copy', { bubbles: true, cancelable: true }), {
    clipboardData: { setData: (_type, data) => { copiedText = data; } },
  });
  newEditor.dispatchEvent(copyEv);
  assert.equal(copiedText, '/grill-me 帮我评审方案', 'copying inline skill selection preserves canonical /skill-name syntax');

  // 提交新建会话
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => publishedBodies.length === 1);
  assert.equal(publishedBodies[0].goal, '/grill-me 帮我评审方案');
  assert.deepEqual(publishedBodies[0].skills, [{ name: 'grill-me', path: '/repo/.claude/skills/grill-me/SKILL.md' }]);

  // === 4. 会话时间轴回放 Skill 徽标、系统事件条与 `/compact` 原生命令 ===
  document.querySelector('[data-session="wi-session-1"]').click();
  await until(() => Boolean(document.querySelector('[data-session-compose] [data-composer-editor="session"]')));
  assert.equal(document.querySelector('[data-composer-skills]'), null, 'session reply composer also has no top skills strip');

  // 回放包含可点击 Skill 徽标与系统事件条
  const skillPill = document.querySelector('.session-skill-pill[data-open-skill-name="grill-me"]');
  assert.ok(skillPill, 'replayed user message renders clickable inline skill badge');
  const sysEvent = document.querySelector('.session-system-event[data-command="compact"]');
  assert.ok(sysEvent, 'session timeline renders compact system event strip');
  assert.match(sysEvent.textContent, /已压缩上下文/);

  // 输入 `/compact` 并按 Enter 立即触发 POST /stages/:id/command
  const replyEditor = document.querySelector('[data-session-compose] [data-composer-editor="session"]');
  setEditorInput(replyEditor, '/com', 4);
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('/compact'));
  replyEditor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await until(() => commandCalls.length === 1 && replyEditor.getAttribute('aria-disabled') === 'false');
  assert.equal(commandCalls[0].name, 'compact');
  assert.equal(readComposerValue(replyEditor), '');

  // P1 #7: 活跃会话中通过「最近使用的模型」快捷键 `1` 同时切换模型与思考强度时必须串行（先等 model 完成再发 effort）
  setEditorInput(replyEditor, '/model ', 7);
  assert.equal(slashPopover.hidden, false);
  assert.match(slashPopover.textContent, /最近使用的模型/);
  replyEditor.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '1', bubbles: true }));
  await until(() => modelEffortTimeline.length === 3);
  assert.deepEqual(modelEffortTimeline, ['model:start:opus', 'model:end:opus', 'effort:start:xhigh']);

  // 会话回复输入框内联高亮 Skill 并发送携带 skills[]（即使删掉技能与正文间空格也能正确补齐边界）
  setEditorInput(replyEditor, '/grill-me 继续检查', 14);
  const sessionToken = replyEditor.querySelector('.composer-skill-token[data-composer-skill="grill-me"]');
  assert.ok(sessionToken, 'session reply editor renders matched skill inline');
  assert.ok(sessionToken.querySelector('.composer-skill-icon'), 'session reply inline skill has icon');
  assert.equal(sessionToken.querySelector('button'), null, 'session reply inline skill has no delete button');
  // 模拟删掉技能右侧空格后再发送（确保 serializeComposerForSubmit 补齐边界空格）
  sessionToken.nextSibling.nodeValue = '继续检查';
  replyEditor.dispatchEvent(new dom.window.InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
  assert.equal(readComposerValue(replyEditor), '/grill-me继续检查');
  document.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => publishedBodies.length === 2);
  assert.equal(publishedBodies[1].body, '/grill-me 继续检查');
  assert.deepEqual(publishedBodies[1].skills, [{ name: 'grill-me', path: '/repo/.claude/skills/grill-me/SKILL.md' }]);
  assert.equal(readComposerValue(replyEditor), '');

  // 回放中的 Skill 徽标点击可按 (engine, name) 跳转至技能管理页并加载 claude-grill
  const prevContentCount = contentCalls.length;
  document.querySelector('.session-skill-pill[data-open-skill-name="grill-me"]').click();
  await until(() => contentCalls.length > prevContentCount);
  assert.equal(contentCalls.at(-1).skillId, 'claude-grill', 'replayed skill pill opens matching (engine, name) skill');
  assert.equal(document.querySelector('[data-skills-tab="claude-code"]').classList.contains('is-active'), true);

  // 点击 Agent 接入中心中 Codex 分组上的「1 技能 →」直达对应引擎页签
  document.querySelector('[data-rail-engines]').click();
  await until(() => Boolean(document.querySelector('[data-ea-open-skills="codex"]')));
  const jumpBtn = document.querySelector('[data-ea-open-skills="codex"]');
  assert.ok(jumpBtn);
  jumpBtn.click();
  assert.equal(document.querySelector('[data-cockpit-body]').classList.contains('is-skills-view'), true);
  assert.equal(document.querySelector('[data-skills-tab="codex"]').classList.contains('is-active'), true);
});
