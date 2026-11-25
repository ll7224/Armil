import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  buildSlashSections,
  detectSlashTrigger,
  extractMatchedSkills,
  parseLeadingNativeCommand,
  removeSkillToken,
} from '../desktop/src/slash.ts';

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

test('cockpit DOM: persistent left rail Skills workspace, /MODEL -> effort drill-down & recent models, skill chips, and /compact command', async t => {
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
      return Response.json({
        engine: 'claude-code',
        skills: skillsSnapshot.skills.filter(s => s.engine === 'claude-code' && s.enabled).map(s => ({
          // 会话态模拟 worktree 路径哈希生成的不同 skillId，用于验证点击 Chip 时按 (engine, name) 回退命中
          id: scope === 'session' ? 'claude-code:worktree-hash-999' : s.id,
          name: s.name, description: s.description, scope: s.scope,
          originPath: s.originPath, resolvedPath: s.resolvedPath, entryFilePath: s.entryFilePath,
        })),
        commands: scope === 'session' ? sessionCommands : baseCommands,
        catalogVersion: 'v1',
      });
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

  // 切到技能页时，左侧 52px 图标栏必须常驻保留！
  const rail = document.querySelector('aside.cockpit-rail');
  assert.ok(rail && !rail.hidden, 'left rail remains persistently visible in Skills view');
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
  assert.match(document.querySelector('[data-skills-workspace]').textContent, /agy 暂无单条原生禁用开关/);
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
  // P2 #13: 先打开底部权限浮层，再输入 `/` 时必须立即隐藏竞态浮层 DOM
  document.querySelector('[data-permission-toggle="new"]').click();
  assert.equal(document.querySelector('[data-permission-popover="new"]').hidden, false);

  const newTextarea = document.querySelector('[data-session-new] textarea[name="goal"]');
  newTextarea.focus();
  newTextarea.value = '/MODEL';
  newTextarea.setSelectionRange(6, 6);
  newTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(document.querySelector('[data-permission-popover="new"]').hidden, true, 'opening slash popover immediately hides competing permission popover DOM');

  const slashPopover = document.querySelector('[data-slash-popover]');
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('模型'));

  // P3 #16: 鼠标点击 textarea 将光标移离普通 /token 时立即关闭浮层
  newTextarea.value = '/gri 后续正文';
  newTextarea.setSelectionRange(9, 9);
  newTextarea.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(slashPopover.hidden, true, 'clicking away from slash token inside textarea closes slash popover');

  // 恢复 `/MODEL` 继续走完整菜单联动
  newTextarea.value = '/MODEL';
  newTextarea.setSelectionRange(6, 6);
  newTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('模型'));

  // 按 Enter 下钻到模型子菜单
  newTextarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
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
  assert.equal(newTextarea.value, '');
  const modelPill = document.querySelector('[data-new-model]');
  assert.equal(modelPill.dataset.modelValue, 'opus');
  assert.equal(modelPill.dataset.effortValue, 'xhigh');

  // 再次输入 `/model ` → 顶部出现「最近使用的模型」编号 1 (Claude Opus · 极高)，按数字键 `1` 快捷选中
  newTextarea.value = '/model ';
  newTextarea.setSelectionRange(7, 7);
  newTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(slashPopover.hidden, false);
  assert.match(slashPopover.textContent, /最近使用的模型/);
  assert.match(slashPopover.textContent, /Claude Opus/);
  newTextarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '1', bubbles: true }));
  assert.equal(slashPopover.hidden, true);
  assert.equal(newTextarea.value, '');

  // `/mode` 子菜单联动底部权限胶囊
  newTextarea.value = '/mode ';
  newTextarea.setSelectionRange(6, 6);
  newTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const bypassRow = [...slashPopover.querySelectorAll('[data-slash-idx]')].find(el => el.textContent.includes('全量放开'));
  assert.ok(bypassRow);
  bypassRow.click();
  assert.equal(document.querySelector('[data-permission-toggle="new"]').dataset.permissionValue, 'bypassPermissions');

  // === 3. `/grill-me` Skill 插入 + Chips + 提交携带 skills[] ===
  newTextarea.value = '/gri';
  newTextarea.setSelectionRange(4, 4);
  newTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('/grill-me'));
  newTextarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(newTextarea.value, '/grill-me ');
  assert.equal(slashPopover.hidden, true);
  const chipSlot = document.querySelector('[data-composer-skills="new"]');
  assert.equal(chipSlot.hidden, false);
  assert.match(chipSlot.textContent, /\/grill-me/);

  // 追加正文并提交新建会话
  newTextarea.value = '/grill-me 帮我评审方案';
  newTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  document.querySelector('[data-session-new]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => publishedBodies.length === 1);
  assert.deepEqual(publishedBodies[0].skills, [{ name: 'grill-me', path: '/repo/.claude/skills/grill-me/SKILL.md' }]);

  // === 4. 会话时间轴回放 Skill 徽标、系统事件条与 `/compact` 原生命令 ===
  document.querySelector('[data-session="wi-session-1"]').click();
  await until(() => Boolean(document.querySelector('[data-session-compose] textarea')));

  // 回放包含可点击 Skill 徽标与系统事件条
  const skillPill = document.querySelector('.session-skill-pill[data-open-skill-name="grill-me"]');
  assert.ok(skillPill, 'replayed user message renders clickable inline skill badge');
  const sysEvent = document.querySelector('.session-system-event[data-command="compact"]');
  assert.ok(sysEvent, 'session timeline renders compact system event strip');
  assert.match(sysEvent.textContent, /已压缩上下文/);

  // 输入 `/compact` 并按 Enter 立即触发 POST /stages/:id/command
  const replyTextarea = document.querySelector('[data-session-compose] textarea[name="input"]');
  replyTextarea.focus();
  replyTextarea.value = '/com';
  replyTextarea.setSelectionRange(4, 4);
  replyTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  await until(() => !slashPopover.hidden && slashPopover.textContent.includes('/compact'));
  replyTextarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await until(() => commandCalls.length === 1 && !replyTextarea.disabled);
  assert.equal(commandCalls[0].name, 'compact');
  assert.equal(replyTextarea.value, '');

  // P1 #7: 活跃会话中通过「最近使用的模型」快捷键 `1` 同时切换模型与思考强度时必须串行（先等 model 完成再发 effort）
  replyTextarea.value = '/model ';
  replyTextarea.setSelectionRange(7, 7);
  replyTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.equal(slashPopover.hidden, false);
  assert.match(slashPopover.textContent, /最近使用的模型/);
  replyTextarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '1', bubbles: true }));
  await until(() => modelEffortTimeline.length === 3);
  assert.deepEqual(modelEffortTimeline, ['model:start:opus', 'model:end:opus', 'effort:start:xhigh']);

  // P1 #8: 会话中引用 worktree-hash skillId 的 Chip，点击预览应按 (engine, name) 回退命中 claude-grill 而非请求不存在的 hash
  const prevContentCount = contentCalls.length;
  replyTextarea.value = '/grill-me 继续检查';
  replyTextarea.setSelectionRange(15, 15);
  replyTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const sessionChipPreview = document.querySelector('[data-composer-skills="wi-session-1"] [data-skill-chip-preview]');
  assert.ok(sessionChipPreview);
  assert.equal(sessionChipPreview.dataset.skillChipPreview, 'claude-code:worktree-hash-999');
  assert.equal(sessionChipPreview.dataset.skillChipName, 'grill-me');
  sessionChipPreview.click();
  await until(() => contentCalls.length > prevContentCount);
  assert.equal(contentCalls.at(-1).skillId, 'claude-grill', 'worktree-hashed skill chip falls back to (engine, name) match');
  assert.equal(document.querySelector('[data-skills-tab="claude-code"]').classList.contains('is-active'), true);

  // 点击引擎弹窗中的「管理技能 →」直达对应引擎页签
  document.querySelector('[data-rail-popover-toggle="engines"]').click();
  const jumpBtn = document.querySelector('[data-open-skills-engine="codex"]');
  assert.ok(jumpBtn);
  jumpBtn.click();
  assert.equal(document.querySelector('[data-cockpit-body]').classList.contains('is-skills-view'), true);
  assert.equal(document.querySelector('[data-skills-tab="codex"]').classList.contains('is-active'), true);
});
