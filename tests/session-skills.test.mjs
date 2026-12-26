import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  LocalSkillCatalog,
  SkillCatalogError,
  parseSkillFrontmatter,
} from '../src/task-center/session-skills.ts';
import {
  compareCodexSemver,
  resolveCodexBinary,
  resolveCodexCommand,
} from '../src/task-center/codex-bin.ts';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';
import { withAttachmentNote } from '../src/task-center/attachments.ts';
import {
  codexSendText,
  parseCodexReviewTarget,
  saveCodexPrompt,
} from '../src/task-center/codex-live.ts';
import {
  agyPromptLine,
  parseAgySessionRounds,
} from '../src/task-center/agy-live.ts';
import {
  buildSessionSystemEvents,
  parseClaudeCommandEnvelope,
  parseSessionRounds,
} from '../src/task-center/session.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { LocalModelCatalog } from '../src/task-center/session-model.ts';
import { CockpitSchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';

function writeSkill(dir, name, description, extraBody = '', extraFiles = {}) {
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${name}\n\n${extraBody || 'Use this skill.'}\n`,
  );
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = join(skillDir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return skillDir;
}

test('parseSkillFrontmatter parses valid YAML, tolerates quotes, and flags missing fields / broken YAML', () => {
  const ok = parseSkillFrontmatter(`---\nname: grill-me\ndescription: "Relentlessly grill a plan"\nargument-hint: "[topic]"\n---\n\n# Body\n`);
  assert.equal(ok.name, 'grill-me');
  assert.equal(ok.description, 'Relentlessly grill a plan');
  assert.equal(ok.argumentHint, '[topic]');
  assert.equal(ok.error, undefined);

  const missingDesc = parseSkillFrontmatter(`---\nname: only-name\n---\n\nBody\n`);
  assert.equal(missingDesc.name, 'only-name');
  assert.equal(missingDesc.description, undefined);

  const broken = parseSkillFrontmatter(`---\nname: [unterminated\n---\n`);
  assert.ok(broken.error);
});

test('LocalSkillCatalog discovers skills across all 3 engines, tracks shadowing & diagnostics, enforces content sandbox, and isolates toggles', async t => {
  const root = mkdtempSync(join(tmpdir(), 'skills-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  const outsideSecret = join(root, 'outside-secret.txt');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(outsideSecret, 'TOP_SECRET_TOKEN=should_never_leak\n');

  // 1. 共享全局技能源 ~/.agents/skills/shared-skill（供 Claude/agy 软链复用）
  const sharedDir = writeSkill(
    join(home, '.agents', 'skills'),
    'shared-skill',
    'Shared cross-engine skill',
    'Shared skill instructions',
    {
      'references/guide.md': '# Reference Guide\nDetails here.\n',
      'resources/bin.dat': Buffer.from([0x00, 0x01, 0x02, 0xff]),
    },
  );
  // 越界软链放在 skill 目录内用于测试逃逸拦截
  symlinkSync(outsideSecret, join(sharedDir, 'references', 'escape.txt'));
  // 超大文件（> 256 KB）测试截断
  writeFileSync(join(sharedDir, 'references', 'huge.md'), 'A'.repeat(300 * 1024));

  // 2. Claude Code 技能：全局 ~/.claude/skills + 软链 + 坏软链 + 项目覆盖 .claude/skills
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  symlinkSync(sharedDir, join(home, '.claude', 'skills', 'shared-skill'));
  writeSkill(join(home, '.claude', 'skills'), 'grill-me', 'Global grill skill');
  symlinkSync(join(root, 'does-not-exist-target'), join(home, '.claude', 'skills', 'broken-link'));
  writeSkill(join(repoDir, '.claude', 'skills'), 'grill-me', 'Project override grill skill');

  // 3. agy 技能：~/.gemini/config/skills + ~/.agents/skills + 项目 .agents/skills + skills.json entries/exclude
  mkdirSync(join(home, '.gemini', 'config', 'skills'), { recursive: true });
  writeSkill(join(home, '.gemini', 'config', 'skills'), 'agy-only', 'Agy global skill');
  const extraSkillsDir = join(root, 'custom-agy-skills');
  writeSkill(extraSkillsDir, 'included-via-manifest', 'Included via skills.json');
  writeSkill(extraSkillsDir, 'excluded-by-config', 'Should be excluded by skills.json');
  writeFileSync(
    join(home, '.gemini', 'config', 'skills.json'),
    JSON.stringify({ entries: [{ path: extraSkillsDir, exclude: ['excluded-by-config'] }] }),
  );
  writeSkill(join(repoDir, '.agents', 'skills'), 'repo-helper', 'Project agy/codex helper');

  // 4. Codex 模拟 skills/list 与 skills/config/write
  const codexSkillDir = writeSkill(join(home, '.codex', 'skills'), 'codex-helper', 'Codex user skill');
  const codexEntryFile = join(codexSkillDir, 'SKILL.md');
  let codexEnabled = true;
  const codexWriteCalls = [];

  const project = { id: 'p1', name: '偃师', workspaceDir: repoDir };
  const catalog = new LocalSkillCatalog(dataDir, {
    env: { HOME: home },
    probeCodex: async () => ({
      skills: [
        {
          name: 'codex-helper',
          description: 'Codex user skill',
          path: codexEntryFile,
          scope: 'user',
          enabled: codexEnabled,
        },
        {
          name: 'repo-helper',
          description: 'Project agy/codex helper',
          path: join(repoDir, '.agents', 'skills', 'repo-helper', 'SKILL.md'),
          scope: 'repo',
          enabled: true,
        },
      ],
      errors: [{ path: join(home, '.codex', 'skills', 'bad', 'SKILL.md'), message: 'broken codex frontmatter' }],
    }),
    toggleCodex: async params => {
      codexWriteCalls.push(params);
      codexEnabled = params.enabled;
      return { effectiveEnabled: params.enabled };
    },
    probeClaude: async () => ({
      commands: [
        { name: 'compact', description: 'Compact context', argumentHint: '[focus]' },
        { name: 'clear', description: 'Clear history' },
        { name: 'vim', description: 'Toggle vim mode' },
        { name: 'theme', description: 'Switch theme' },
        { name: 'review', description: 'Review changes', argumentHint: '[scope]' },
      ],
    }),
  });
  t.after(() => catalog.stop());

  await catalog.warm(['claude-code', 'codex', 'agy'], repoDir);

  const snap = catalog.snapshot({ engines: ['claude-code', 'codex', 'agy'], projects: [project], selectedProjectId: 'p1' });
  assert.equal(snap.selectedProjectId, 'p1');

  // Claude 覆盖检测：项目级 grill-me 覆盖全局 grill-me
  const claudeProjectGrill = snap.skills.find(s => s.engine === 'claude-code' && s.name === 'grill-me' && s.scope === 'project');
  const claudeUserGrill = snap.skills.find(s => s.engine === 'claude-code' && s.name === 'grill-me' && s.scope === 'user');
  assert.ok(claudeProjectGrill);
  assert.ok(claudeUserGrill);
  assert.ok(claudeProjectGrill.shadows?.some(ref => ref.id === claudeUserGrill.id));
  assert.equal(claudeUserGrill.shadowedBy?.id, claudeProjectGrill.id);

  // 断链诊断 + Codex 错误诊断
  assert.ok(snap.diagnostics.some(d => d.engine === 'claude-code' && d.path.includes('broken-link')));
  assert.ok(snap.diagnostics.some(d => d.engine === 'codex' && d.message.includes('broken codex frontmatter')));

  // agy 尊重 skills.json entries/exclude，且全程纯磁盘扫描无外部子进程
  assert.ok(snap.skills.some(s => s.engine === 'agy' && s.name === 'agy-only'));
  assert.ok(snap.skills.some(s => s.engine === 'agy' && s.name === 'included-via-manifest'));
  assert.ok(snap.skills.some(s => s.engine === 'agy' && s.name === 'repo-helper' && s.scope === 'project'));
  assert.equal(snap.skills.some(s => s.engine === 'agy' && s.name === 'excluded-by-config'), false);

  // 安全读取：SKILL.md + 合法附属文件 + 截断 + 拒绝 ../ + 拒绝软链逃逸 + 拒绝二进制
  const sharedClaude = snap.skills.find(s => s.engine === 'claude-code' && s.name === 'shared-skill');
  assert.ok(sharedClaude);
  assert.equal(sharedClaude.isSymlink, true);
  const mdContent = catalog.readSkillContent({ skillId: sharedClaude.id, engines: ['claude-code', 'codex', 'agy'], projects: [project] });
  assert.match(mdContent.content, /Shared skill instructions/);
  const refContent = catalog.readSkillContent({ skillId: sharedClaude.id, file: 'references/guide.md', engines: ['claude-code', 'codex', 'agy'], projects: [project] });
  assert.match(refContent.content, /Reference Guide/);
  const hugeContent = catalog.readSkillContent({ skillId: sharedClaude.id, file: 'references/huge.md', engines: ['claude-code', 'codex', 'agy'], projects: [project] });
  assert.equal(hugeContent.truncated, true);
  assert.ok(Buffer.byteLength(hugeContent.content, 'utf8') <= 256 * 1024);

  assert.throws(
    () => catalog.readSkillContent({ skillId: sharedClaude.id, file: '../outside-secret.txt', engines: ['claude-code', 'codex', 'agy'], projects: [project] }),
    err => err instanceof SkillCatalogError && err.status === 403,
  );
  assert.throws(
    () => catalog.readSkillContent({ skillId: sharedClaude.id, file: 'references/escape.txt', engines: ['claude-code', 'codex', 'agy'], projects: [project] }),
    err => err instanceof SkillCatalogError && err.status === 403,
  );
  assert.throws(
    () => catalog.readSkillContent({ skillId: sharedClaude.id, file: 'resources/bin.dat', engines: ['claude-code', 'codex', 'agy'], projects: [project] }),
    err => err instanceof SkillCatalogError && err.status === 415,
  );

  // `/` 目录校验：new 模式含 UI 子菜单 + 无需活跃会话的 /goal，session 模式含无头白名单命令且过滤 TUI 命令 (/vim, /theme)
  const newSlash = catalog.slashCatalog({ engine: 'claude-code', scope: 'new', project });
  assert.deepEqual(newSlash.commands.map(c => c.name), ['model', 'effort', 'mode', 'goal']);
  assert.equal(newSlash.skills.filter(s => s.name === 'grill-me').length, 1, 'shadowed duplicate removed from slash catalog');
  assert.equal(newSlash.skills.find(s => s.name === 'grill-me')?.overridesGlobal, true);

  const sessionSlash = catalog.slashCatalog({ engine: 'claude-code', scope: 'session', project });
  assert.ok(sessionSlash.commands.some(c => c.name === 'compact'));
  assert.ok(sessionSlash.commands.some(c => c.name === 'review'));
  assert.equal(sessionSlash.commands.some(c => c.name === 'vim' || c.name === 'theme'), false);

  // 分层开关：
  // 1) Claude 禁用写入 cockpit-skill-prefs.json 并产出 Skill(<name>)，绝不改 ~/.claude/settings.json
  const claudeToggle = await catalog.toggleSkill({
    engine: 'claude-code',
    skillId: claudeProjectGrill.id,
    enabled: false,
    engines: ['claude-code', 'codex', 'agy'],
    projects: [project],
  });
  assert.equal(claudeToggle.effectScope, 'cockpit_session');
  assert.deepEqual(catalog.claudeDisabledSkills(), ['grill-me']);
  const prefsOnDisk = JSON.parse(readFileSync(join(dataDir, 'cockpit-skill-prefs.json'), 'utf8'));
  assert.deepEqual(prefsOnDisk.claudeDisabledSkills, ['grill-me']);
  assert.equal(catalog.slashCatalog({ engine: 'claude-code', scope: 'session', project }).skills.some(s => s.name === 'grill-me'), false);

  // 2) agy 隐藏仅记录 agyHiddenSkills 并诚实告知边界
  const agyOnly = snap.skills.find(s => s.engine === 'agy' && s.name === 'agy-only');
  const agyToggle = await catalog.toggleSkill({
    engine: 'agy',
    skillId: agyOnly.id,
    enabled: false,
    engines: ['claude-code', 'codex', 'agy'],
    projects: [project],
  });
  assert.equal(agyToggle.effectScope, 'menu_hide_only');
  assert.match(agyToggle.notice ?? '', /自动发现/);
  assert.equal(catalog.slashCatalog({ engine: 'agy', scope: 'session', project }).skills.some(s => s.name === 'agy-only'), false);

  // 3) Codex 走原生 skills/config/write
  const codexSkill = snap.skills.find(s => s.engine === 'codex' && s.name === 'codex-helper');
  const codexToggle = await catalog.toggleSkill({
    engine: 'codex',
    skillId: codexSkill.id,
    enabled: false,
    engines: ['claude-code', 'codex', 'agy'],
    projects: [project],
  });
  assert.equal(codexToggle.effectScope, 'native_global');
  assert.equal(codexWriteCalls.length, 1);
  assert.equal(codexWriteCalls[0].path, codexEntryFile);
  assert.equal(codexWriteCalls[0].enabled, false);

  // resolveAllowedSkills 拒绝伪造路径或已禁用技能，只返回合法已发现技能
  const allowed = catalog.resolveAllowedSkills({
    engine: 'claude-code',
    project,
    requested: [
      { name: 'shared-skill', path: '/etc/passwd' },
      { name: 'grill-me', path: '/tmp/fake' }, // 已禁用，应被过滤
      { name: 'nonexistent', path: '/tmp/fake2' },
    ],
  });
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0].name, 'shared-skill');
  assert.equal(allowed[0].path, sharedClaude.entryFilePath);
});

test('LocalSkillCatalog skill versions follow catalog content, not routine probes, and reach the cockpit poll after uninstall', async t => {
  const root = mkdtempSync(join(tmpdir(), 'skills-version-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeSkill(join(home, '.claude', 'skills'), 'keep-me', 'Stays installed');
  writeSkill(join(home, '.claude', 'skills'), 'remove-me', 'Uninstalled during the test');

  const project = { id: 'p1', name: '偃师', workspaceDir: repoDir };
  let probes = 0;
  const catalog = new LocalSkillCatalog(dataDir, {
    env: { HOME: home },
    probeClaude: async () => { probes += 1; return { commands: [{ name: 'compact', description: 'Compact context' }] }; },
    watchIntervalMs: 20,
    watchDebounceMs: 10,
  });
  t.after(() => catalog.stop());

  const initial = catalog.engineSkillCounts('claude-code', project);
  // 管理视图仅统计用户外部安装/插件/项目技能（2 个用户技能；随仓库内置协作技能 collab-verify / collab-dual-review 不计入管理页）
  assert.equal(initial?.skillCount, 2);
  assert.match(initial?.skillVersion ?? '', /^[0-9a-f]{12}$/);
  assert.equal(catalog.engineSkillCounts('claude-code', project)?.skillVersion, initial?.skillVersion, 'same content keeps the same version');
  // 非三家扩展引擎不误套 agy / codex 技能目录，返回 undefined
  assert.equal(catalog.engineSkillCounts('cursor', project), undefined);

  // 技能页快照与轮询同口径；未配置的引擎不带版本
  const snap = catalog.snapshot({ engines: ['claude-code'], projects: [project], selectedProjectId: 'p1' });
  assert.equal(snap.engines['claude-code'].skillVersion, initial?.skillVersion);
  assert.equal(snap.engines.codex.skillVersion, undefined);
  assert.equal(snap.skills.some(s => s.scope === 'builtin' || s.name === 'collab-verify' || s.name === 'collab-dual-review'), false);
  // 完整底层目录与 / 补全菜单仍保留内置协作技能（Q3=A）
  const fullSnap = catalog.snapshot({ engines: ['claude-code'], projects: [project], selectedProjectId: 'p1', includeBuiltin: true });
  assert.ok(fullSnap.skills.some(s => s.name === 'collab-verify' && s.origin === 'armil_bundled'));
  assert.ok(catalog.slashCatalog({ engine: 'claude-code', scope: 'session', project }).skills.some(s => s.name === 'collab-verify'));

  // 例行探测只刷新探测时间，没发现新内容时版本不变（桌面端不会白白重拉）
  await catalog.refresh(['claude-code'], repoDir);
  assert.equal(probes, 1);
  assert.ok(catalog.snapshot({ engines: ['claude-code'], projects: [project], selectedProjectId: 'p1' }).engines['claude-code'].probedAt);
  assert.equal(catalog.engineSkillCounts('claude-code', project)?.skillVersion, initial?.skillVersion);

  // 卸载一个技能目录：监视器发现后，轮询读到的版本随之改变
  catalog.startMonitoring(['claude-code'], [project]);
  rmSync(join(home, '.claude', 'skills', 'remove-me'), { recursive: true, force: true });
  let next = initial;
  const deadline = Date.now() + 5000;
  while (next?.skillVersion === initial?.skillVersion && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
    next = catalog.engineSkillCounts('claude-code', project);
  }
  assert.notEqual(next?.skillVersion, initial?.skillVersion);
  assert.equal(next?.skillCount, 1);
});

test('Codex skill UserInput serialization, review target parsing, and maintenance command event isolation', t => {
  const root = mkdtempSync(join(tmpdir(), 'skills-proto-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const inbox = new AttemptInbox(root);
  inbox.markTakenOver('admin');
  writeFileSync(join(root, 'codex.json'), JSON.stringify({ threadId: 'thr-1', settledStartSeq: 0 }));
  const skills = [{ name: 'grill-me', path: '/tmp/skills/grill-me/SKILL.md', displayName: 'Grill Me', scope: 'user' }];
  saveCodexPrompt(root, '请评审架构', undefined, [], skills);
  const promptData = JSON.parse(readFileSync(join(root, 'prompt.json'), 'utf8'));
  assert.deepEqual(promptData.skills, skills);

  const seq = codexSendText(inbox, root, '继续检查 /grill-me', 'admin', 'on-request', '继续检查 /grill-me', undefined, undefined, [], undefined, skills);
  const entry = inbox.entries().find(item => item.seq === seq);
  assert.ok(entry);
  assert.deepEqual(entry.skills, [{ name: 'grill-me', displayName: 'Grill Me', scope: 'user' }]);
  const rpc = JSON.parse(entry.line);
  assert.equal(rpc.method, 'turn/start');
  assert.deepEqual(rpc.params.input[1], { type: 'skill', name: 'grill-me', path: '/tmp/skills/grill-me/SKILL.md' });

  // parseCodexReviewTarget
  assert.deepEqual(parseCodexReviewTarget(''), { type: 'uncommittedChanges' });
  assert.deepEqual(parseCodexReviewTarget('base:main'), { type: 'baseBranch', branch: 'main' });
  assert.deepEqual(parseCodexReviewTarget('@branch:release/1.0'), { type: 'baseBranch', branch: 'release/1.0' });
  assert.deepEqual(parseCodexReviewTarget('commit:abc1234'), { type: 'commit', sha: 'abc1234' });
  assert.deepEqual(parseCodexReviewTarget('重点看安全漏洞'), { type: 'custom', instructions: '重点看安全漏洞' });

  // 维护命令 (/compact) 不产生假轮次、不破坏上一轮 review 状态、生成紧凑系统事件条
  const promptLine = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '修复登录问题' }] } });
  const compactLine = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '/compact' }] } });
  const entries = [
    { seq: 1, kind: 'prompt', at: '2026-11-24T10:00:00.000Z', text: '修复登录问题', skills: [{ name: 'grill-me', scope: 'user' }], line: promptLine },
    { seq: 2, kind: 'command', commandName: 'compact', at: '2026-11-24T10:01:00.000Z', text: '/compact', line: compactLine },
  ];
  const claudeLog = [
    promptLine,
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '已完成修复。\n\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', duration_ms: 1200, result: '已完成修复。\n\n状态：完成' }),
    compactLine,
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 48000 } }),
    JSON.stringify({ type: 'result', subtype: 'success', result: 'Compacted conversation successfully.' }),
  ].join('\n');

  const parsed = parseSessionRounds(claudeLog, entries, 2);
  assert.equal(parsed.rounds.length, 1, 'maintenance command must not create a second business round');
  assert.equal(parsed.rounds[0].state, 'review', 'round 1 stays in review state');
  assert.deepEqual(parsed.rounds[0].inputs[0].skills, [{ name: 'grill-me', scope: 'user' }]);

  const sysEvents = buildSessionSystemEvents('claude-code', claudeLog, entries, 2, parsed.rounds);
  assert.equal(sysEvents.length, 1);
  assert.equal(sysEvents[0].command, 'compact');
  assert.equal(sysEvents[0].status, 'ok');
  assert.equal(sysEvents[0].afterRound, 1);
  assert.match(sysEvents[0].summary, /压缩上下文/);
});

test('cockpit skills & slash HTTP API serves inventory, content sandbox, toggle, slash-catalog, and stage command', async t => {
  const root = mkdtempSync(join(tmpdir(), 'skills-http-'));
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  writeSkill(join(home, '.claude', 'skills'), 'grill-me', 'Claude grill skill', 'Ask hard questions');
  writeSkill(join(repoDir, '.agents', 'skills'), 'repo-check', 'Repo check skill', 'Verify repository');

  const { db, lock } = openDatabase(join(dataDir, 'center.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const project = { id: 'p', name: '偃师', workspaceDir: repoDir };

  const modelCatalog = new LocalModelCatalog(dataDir, {
    env: { HOME: home },
    probe: async () => ({ options: [{ value: 'opus', label: 'Opus', supportedEfforts: ['low', 'medium', 'high'] }], routeKind: 'official', routeLabel: 'Official', quotaState: 'unsupported' }),
  });
  await modelCatalog.warm(['claude-code', 'codex', 'agy']);

  const skillCatalog = new LocalSkillCatalog(dataDir, {
    env: { HOME: home },
    probeCodex: async () => ({
      skills: [{ name: 'repo-check', description: 'Repo check skill', path: join(repoDir, '.agents', 'skills', 'repo-check', 'SKILL.md'), scope: 'repo', enabled: true }],
      errors: [],
    }),
    probeClaude: async () => ({
      commands: [{ name: 'compact', description: 'Compact' }, { name: 'review', description: 'Review' }],
    }),
  });
  await skillCatalog.warm(['claude-code', 'codex', 'agy'], repoDir);

  // 创建一个已认领阶段，用于测试 /stages/:id/command
  const wi = store.createWorkItem({
    projectId: 'p',
    title: '测试会话',
    goal: '测试命令',
    template: 'session',
    requestedAgents: { develop: 'claude' },
  });
  const stage = store.listStageTasks(wi.id)[0];
  const claimedStage = store.claimStage(stage.id, 'claude', 60_000, 'claude');
  assert.ok(claimedStage);

  const commandCalls = [];
  let simulateBusy = false;
  const fakeExecutor = {
    // 驾驶舱 HTTP 层每次发消息 / 命令前都会问会话是否休眠（#230）；这里的会话都在运行
    isParked: () => false,
    session: () => ({
      stageId: claimedStage.id,
      attempt: claimedStage.attempts,
      state: 'waiting',
      rounds: [],
      systemEvents: [],
      pendingInputs: [],
      permissionMode: 'auto',
      canAccept: false,
      approvals: [],
    }),
    diff: () => ({ rounds: [] }),
    sessionWorktree: () => repoDir,
    sessionRuntimeCommands: () => [],
    runCommand: (targetStage, name, args) => {
      if (simulateBusy) throw Object.assign(new Error('当前轮正在运行，请等待当前轮结束'), { status: 409 });
      commandCalls.push({ stageId: targetStage.id, name, args });
      return {
        accepted: true,
        seq: 1,
        isMaintenanceCommand: name === 'compact',
        event: {
          id: 'cmd:1',
          seq: 1,
          at: new Date().toISOString(),
          afterRound: 0,
          command: name,
          status: 'running',
          summary: '正在压缩上下文…',
        },
      };
    },
  };

  const server = createTaskCenterServer({
    store,
    tokens,
    projects: [project],
    cockpit: {
      executor: fakeExecutor,
      projectId: 'p',
      modelCatalog,
      skillCatalog,
      agents: [
        { id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', projects: ['p'] },
        { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', projects: ['p'] },
        { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', projects: ['p'] },
      ],
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    modelCatalog.stop();
    skillCatalog.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    lock?.release();
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  // 1. /api/v1/cockpit 引擎卡包含 skillCount 与技能目录版本
  const cockpitRes = await fetch(`${baseUrl}/api/v1/cockpit`, { headers });
  assert.equal(cockpitRes.status, 200);
  const cockpitBody = CockpitSchema.parse(await cockpitRes.json());
  const claudeEngine = cockpitBody.engines?.find(e => e.engine === 'claude-code');
  // 管理视图仅计入外部安装/插件/项目技能（1 个用户技能 grill-me；内置协作技能不计入管理页角标）
  assert.equal(claudeEngine?.skillCount, 1);
  assert.match(claudeEngine?.skillVersion ?? '', /^[0-9a-f]{12}$/);

  // 2. GET /api/v1/cockpit/skills（默认驾驶舱项目时，快照里的目录版本与轮询同口径）
  const skillsRes = await fetch(`${baseUrl}/api/v1/cockpit/skills`, { headers });
  assert.equal(skillsRes.status, 200);
  const skillsSnap = await skillsRes.json();
  const grill = skillsSnap.skills.find(s => s.engine === 'claude-code' && s.name === 'grill-me');
  assert.ok(grill);
  assert.equal(skillsSnap.engines['claude-code'].skillVersion, claudeEngine.skillVersion);

  // 3. GET /api/v1/cockpit/skills/content 正常读取与 403 越界拒绝
  const contentRes = await fetch(`${baseUrl}/api/v1/cockpit/skills/content?skillId=${encodeURIComponent(grill.id)}`, { headers });
  assert.equal(contentRes.status, 200);
  const contentBody = await contentRes.json();
  assert.match(contentBody.content, /Ask hard questions/);

  const badTraversal = await fetch(`${baseUrl}/api/v1/cockpit/skills/content?skillId=${encodeURIComponent(grill.id)}&file=..%2Fsecret.txt`, { headers });
  assert.equal(badTraversal.status, 403);

  // 4. GET /api/v1/cockpit/slash-catalog
  const slashBefore = await fetch(`${baseUrl}/api/v1/cockpit/slash-catalog?agentId=claude&scope=session&stageId=${encodeURIComponent(claimedStage.id)}`, { headers });
  assert.equal(slashBefore.status, 200);
  const slashBody = await slashBefore.json();
  assert.ok(slashBody.skills.some(s => s.name === 'grill-me'));
  assert.ok(slashBody.commands.some(c => c.name === 'compact'));

  // 5. POST /api/v1/cockpit/skills/toggle 后立即从 slash-catalog 隐藏
  const toggleRes = await fetch(`${baseUrl}/api/v1/cockpit/skills/toggle`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ engine: 'claude-code', skillId: grill.id, enabled: false }),
  });
  assert.equal(toggleRes.status, 200);
  const toggleBody = await toggleRes.json();
  assert.equal(toggleBody.effectScope, 'cockpit_session');

  const slashAfter = await (await fetch(`${baseUrl}/api/v1/cockpit/slash-catalog?agentId=claude&scope=session&stageId=${encodeURIComponent(claimedStage.id)}`, { headers })).json();
  assert.equal(slashAfter.skills.some(s => s.name === 'grill-me'), false);

  // 关闭技能后，轮询带回的目录版本随之改变（桌面端据此重拉技能页与 `/` 浮层）
  const cockpitAfterToggle = CockpitSchema.parse(await (await fetch(`${baseUrl}/api/v1/cockpit`, { headers })).json());
  const claudeAfterToggle = cockpitAfterToggle.engines?.find(e => e.engine === 'claude-code');
  assert.equal(claudeAfterToggle?.skillCount, 0);
  assert.notEqual(claudeAfterToggle?.skillVersion, claudeEngine.skillVersion);

  // 6. POST /api/v1/cockpit/skills/refresh
  const refreshRes = await fetch(`${baseUrl}/api/v1/cockpit/skills/refresh`, { method: 'POST', headers, body: '{}' });
  assert.equal(refreshRes.status, 200);
  const refreshBody = await refreshRes.json();
  assert.ok(Array.isArray(refreshBody.skills));

  // 7. POST /api/v1/stages/:id/command 正常执行 + 运行中 409 冲突
  const cmdOk = await fetch(`${baseUrl}/api/v1/stages/${encodeURIComponent(claimedStage.id)}/command?attempt=${claimedStage.attempts}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'compact' }),
  });
  assert.equal(cmdOk.status, 202);
  const cmdBody = await cmdOk.json();
  assert.equal(cmdBody.accepted, true);
  assert.equal(cmdBody.isMaintenanceCommand, true);
  assert.equal(commandCalls.length, 1);

  simulateBusy = true;
  const cmdBusy = await fetch(`${baseUrl}/api/v1/stages/${encodeURIComponent(claimedStage.id)}/command?attempt=${claimedStage.attempts}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'compact' }),
  });
  assert.equal(cmdBusy.status, 409);
});

test('review regressions: agy /compact isolation, Claude multi-command pairing, ReDoS & repo skills.json containment, Codex nativePath/scope toggle, HTTP stageId & intervention classification, OpenAPI schemas', async t => {
  // === 1. P0 #1: agy /compact 维护命令不创建假轮次、不重开上一轮，且在系统事件条捕获 detail ===
  const agyRound1Chunk = JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成排查。\n\n状态：完成' } } },
  });
  const agyRound1Done = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } });
  const afterRound1Bytes = Buffer.byteLength(`${agyRound1Chunk}\n${agyRound1Done}\n`, 'utf8');
  const agyCompactChunk = JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Context compacted to 12k tokens.' } } },
  });
  const agyCompactDone = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  const agyEntries = [
    { seq: 1, kind: 'prompt', method: 'session/prompt', at: '2026-11-24T10:00:00.000Z', text: '排查问题', logOffset: 0, line: agyPromptLine(1, 's1', '排查问题') },
    { seq: 2, kind: 'command', commandName: 'compact', method: 'session/prompt', at: '2026-11-24T10:01:00.000Z', text: '/compact', logOffset: afterRound1Bytes, line: agyPromptLine(2, 's1', '/compact') },
  ];
  const agyLog = [agyRound1Chunk, agyRound1Done, agyCompactChunk, agyCompactDone].join('\n');
  const agyParsed = parseAgySessionRounds(agyLog, agyEntries, 2);
  assert.equal(agyParsed.rounds.length, 1, 'agy /compact must not create a second business round');
  assert.equal(agyParsed.rounds[0].state, 'review', 'agy /compact must not reopen round 1');
  assert.equal(agyParsed.pendingInputs.length, 0);
  assert.equal(agyParsed.rounds[0].steps.some(s => (s.text ?? '').includes('compacted')), false);

  const agyEvents = buildSessionSystemEvents('agy', agyLog, agyEntries, 2, agyParsed.rounds);
  assert.equal(agyEvents.length, 1);
  assert.equal(agyEvents[0].command, 'compact');
  assert.equal(agyEvents[0].status, 'ok');
  assert.equal(agyEvents[0].afterRound, 1);
  assert.equal(agyEvents[0].detail, 'Context compacted to 12k tokens.');

  // === 2. P0 #2: Claude 多条维护命令 + 后续运行中轮次精确配对，不误判已完成命令退回 running ===
  const p1 = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第 1 轮任务' }] } });
  const c1 = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '/cost' }] } });
  const c2 = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '/context' }] } });
  const p2 = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第 2 轮任务' }] } });
  const claudeEntries = [
    { seq: 1, kind: 'prompt', at: '2026-11-24T10:00:00.000Z', text: '第 1 轮任务', line: p1 },
    { seq: 2, kind: 'command', commandName: 'cost', at: '2026-11-24T10:01:00.000Z', text: '/cost', line: c1 },
    { seq: 3, kind: 'command', commandName: 'context', at: '2026-11-24T10:02:00.000Z', text: '/context', line: c2 },
    { seq: 4, kind: 'prompt', at: '2026-11-24T10:03:00.000Z', text: '第 2 轮任务', line: p2 },
  ];
  const claudeLog = [
    p1,
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '第 1 轮完成\n\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', duration_ms: 500, result: '第 1 轮完成\n\n状态：完成' }),
    c1,
    JSON.stringify({ type: 'result', subtype: 'success', result: 'Total cost: $0.12' }),
    c2,
    JSON.stringify({ type: 'result', subtype: 'success', result: 'Context usage: 18%' }),
    p2,
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '正在执行第 2 轮…' }] } }),
  ].join('\n');
  const claudeParsed = parseSessionRounds(claudeLog, claudeEntries, 4);
  assert.equal(claudeParsed.rounds.length, 2);
  assert.equal(claudeParsed.rounds[0].state, 'review');
  assert.equal(claudeParsed.rounds[1].state, 'running');
  const claudeEvents = buildSessionSystemEvents('claude-code', claudeLog, claudeEntries, 4, claudeParsed.rounds);
  assert.equal(claudeEvents.length, 2);
  assert.equal(claudeEvents[0].command, 'cost');
  assert.equal(claudeEvents[0].status, 'ok');
  assert.equal(claudeEvents[0].detail, 'Total cost: $0.12');
  assert.equal(claudeEvents[1].command, 'context');
  assert.equal(claudeEvents[1].status, 'ok');
  assert.equal(claudeEvents[1].detail, 'Context usage: 18%');

  // 未完成的第二条命令应保持 running，不影响已完成的第一条命令
  const claudePartialLog = [
    p1,
    JSON.stringify({ type: 'result', subtype: 'success', result: '第 1 轮完成\n\n状态：完成' }),
    c1,
    JSON.stringify({ type: 'result', subtype: 'success', result: 'Total cost: $0.12' }),
    c2,
  ].join('\n');
  const partialEvents = buildSessionSystemEvents('claude-code', claudePartialLog, claudeEntries.slice(0, 3), 3, claudeParsed.rounds.slice(0, 1));
  assert.equal(partialEvents[0].status, 'ok');
  assert.equal(partialEvents[1].status, 'running');

  // === 3. P1 #6 & P2 #10: ReDoS 安全 glob、项目 skills.json 越界路径拦截、Codex nativePath 与作用域精确开关 ===
  const root = mkdtempSync(join(tmpdir(), 'skills-review-fixes-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  const worktreeDir = join(root, 'worktree');
  const outsideSkillsDir = join(root, 'outside-skills');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(outsideSkillsDir, { recursive: true });

  writeSkill(outsideSkillsDir, 'secret-outside', 'Should never be loaded by repo skills.json');
  const localExtraDir = join(repoDir, 'custom-skills');
  writeSkill(localExtraDir, 'skip-me', 'Excluded by glob');
  writeSkill(localExtraDir, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!', 'ReDoS guard candidate');
  mkdirSync(join(repoDir, '.agents'), { recursive: true });
  writeFileSync(join(repoDir, '.agents', 'skills.json'), JSON.stringify({
    entries: [
      { path: '../outside-skills' },
      { path: './custom-skills', exclude: ['(a+)+$', 'skip-*'] },
    ],
  }));

  // Codex 双作用域同名技能（user 软链 + repo 独立目录）
  const sharedSource = writeSkill(join(home, '.agents', 'skills'), 'same-name', 'Shared user codex skill');
  mkdirSync(join(home, '.codex', 'skills'), { recursive: true });
  const codexUserLinkDir = join(home, '.codex', 'skills', 'same-name');
  symlinkSync(sharedSource, codexUserLinkDir);
  const codexUserRawPath = join(codexUserLinkDir, 'SKILL.md');
  const codexRepoDir = writeSkill(join(repoDir, '.codex', 'skills'), 'same-name', 'Repo codex skill');
  const codexRepoRawPath = join(codexRepoDir, 'SKILL.md');
  const codexToggles = [];

  const project = { id: 'p', name: '偃师', workspaceDir: repoDir };
  const catalog = new LocalSkillCatalog(dataDir, {
    env: { HOME: home },
    probeCodex: async () => ({
      skills: [
        { name: 'same-name', description: 'Shared user codex skill', path: codexUserRawPath, scope: 'user', enabled: true },
        { name: 'same-name', description: 'Repo codex skill', path: codexRepoRawPath, scope: 'repo', enabled: true },
      ],
      errors: [],
    }),
    toggleCodex: async params => {
      codexToggles.push(params);
      return { effectiveEnabled: params.enabled };
    },
    probeClaude: async () => ({ commands: [{ name: 'review', description: 'Review' }] }),
  });
  t.after(() => catalog.stop());

  const startMs = Date.now();
  await catalog.warm(['claude-code', 'codex', 'agy'], repoDir);
  const snap = catalog.snapshot({ engines: ['claude-code', 'codex', 'agy'], projects: [project], selectedProjectId: 'p' });
  assert.ok(Date.now() - startMs < 2000, 'ReDoS-like exclude pattern must complete quickly');

  assert.equal(snap.skills.some(s => s.name === 'secret-outside'), false, 'project skills.json must not escape repoRoot');
  assert.ok(snap.diagnostics.some(d => d.engine === 'agy' && d.message.includes('越界路径')));
  assert.equal(snap.skills.some(s => s.engine === 'agy' && s.name === 'skip-me'), false);
  assert.ok(snap.skills.some(s => s.engine === 'agy' && s.name === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!'));

  // 关闭 user 作用域的 Codex 技能时：应原样传回 nativePath，且绝不误改 repo 同名技能的 enabled 状态
  const codexUserSkill = snap.skills.find(s => s.engine === 'codex' && s.name === 'same-name' && s.scope === 'user');
  const codexRepoSkill = snap.skills.find(s => s.engine === 'codex' && s.name === 'same-name' && s.scope === 'project');
  assert.ok(codexUserSkill && codexRepoSkill);
  await catalog.toggleSkill({
    engine: 'codex',
    skillId: codexUserSkill.id,
    enabled: false,
    engines: ['claude-code', 'codex', 'agy'],
    projects: [project],
  });
  assert.equal(codexToggles.length, 1);
  assert.equal(codexToggles[0].path, codexUserRawPath, 'Codex config/write must receive original nativePath');
  const snapAfter = catalog.snapshot({ engines: ['claude-code', 'codex', 'agy'], projects: [project], selectedProjectId: 'p' });
  assert.equal(snapAfter.skills.find(s => s.id === codexUserSkill.id)?.enabled, false);
  assert.equal(snapAfter.skills.find(s => s.id === codexRepoSkill.id)?.enabled, true, 'same-named repo skill must remain enabled');

  // === 4. P1 #8, P1 #9, P3 #17: HTTP stageId worktree 读取、/review 介入分类 called、OpenAPI 契约 ===
  writeSkill(join(worktreeDir, '.claude', 'skills'), 'wt-only-skill', 'Worktree only skill', 'Inside worktree content');
  const { db, lock } = openDatabase(join(dataDir, 'review-http.db'));
  const store = new TaskStore(db);
  const tokens = new AdminTokenStore(db);
  const token = tokens.issue();
  const wi = store.createWorkItem({
    projectId: 'p',
    title: '回归验证会话',
    goal: '测试',
    template: 'session',
    requestedAgents: { develop: 'claude' },
  });
  const stage = store.listStageTasks(wi.id)[0];
  const claimedStage = store.claimStage(stage.id, 'claude', 60_000, 'claude');
  assert.ok(claimedStage);

  let sessionState = 'waiting';
  const server = createTaskCenterServer({
    store,
    tokens,
    projects: [project],
    cockpit: {
      executor: {
        isParked: () => false,
        session: () => ({
          stageId: claimedStage.id,
          attempt: claimedStage.attempts,
          state: sessionState,
          rounds: [{ number: 1, state: 'review', inputs: [], steps: [], conclusion: 'done' }],
          systemEvents: [],
          pendingInputs: [],
          permissionMode: 'auto',
          canAccept: true,
          approvals: [],
        }),
        diff: () => ({ rounds: [] }),
        sessionWorktree: () => worktreeDir,
        sessionRuntimeCommands: () => [],
        runCommand: (_targetStage, name) => {
          // 模拟 runCommand 同步把会话状态推入 running（修复前会导致介入被误判为 proactive）
          sessionState = 'running';
          return { accepted: true, seq: 2, isMaintenanceCommand: name === 'compact' };
        },
      },
      projectId: 'p',
      skillCatalog: catalog,
      agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', projects: ['p'] }],
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    lock?.release();
    db.close();
  });

  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const wtSkills = await (await fetch(`${baseUrl}/api/v1/cockpit/skills?stageId=${encodeURIComponent(claimedStage.id)}`, { headers })).json();
  const wtOnly = wtSkills.skills.find(s => s.engine === 'claude-code' && s.name === 'wt-only-skill');
  assert.ok(wtOnly, 'stageId skills snapshot includes worktree-only skill');

  const wtContentRes = await fetch(`${baseUrl}/api/v1/cockpit/skills/content?skillId=${encodeURIComponent(wtOnly.id)}&stageId=${encodeURIComponent(claimedStage.id)}`, { headers });
  assert.equal(wtContentRes.status, 200, 'content endpoint resolves worktree-only skill when stageId is passed');
  const wtContent = await wtContentRes.json();
  assert.match(wtContent.content, /Inside worktree content/);

  const reviewRes = await fetch(`${baseUrl}/api/v1/stages/${encodeURIComponent(claimedStage.id)}/command?attempt=${claimedStage.attempts}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'review', args: 'base:main' }),
  });
  assert.equal(reviewRes.status, 202);
  const interventionsRes = await fetch(`${baseUrl}/api/v1/cockpit/interventions`, { headers });
  assert.equal(interventionsRes.status, 200);
  const interventionsBody = await interventionsRes.json();
  assert.equal(interventionsBody.totals.called, 1, 'non-maintenance /review while waiting must be classified as called (not proactive)');
  assert.equal(interventionsBody.totals.proactive, 0);

  // OpenAPI 契约包含全部 6 条新路径及结构化 schema
  const openapi = buildOpenApiDocument('1.0.0');
  for (const route of [
    '/api/v1/cockpit/skills',
    '/api/v1/cockpit/skills/refresh',
    '/api/v1/cockpit/skills/content',
    '/api/v1/cockpit/skills/toggle',
    '/api/v1/cockpit/slash-catalog',
    '/api/v1/stages/{id}/command',
  ]) {
    assert.ok(openapi.paths?.[route], `OpenAPI documents ${route}`);
  }
  for (const schemaName of [
    'DiscoveredSkill',
    'CockpitSkillsSnapshot',
    'SkillContentResult',
    'SkillToggleResult',
    'CockpitSlashCatalog',
    'StageCommandResult',
  ]) {
    assert.ok(openapi.components?.schemas?.[schemaName], `OpenAPI registers schema ${schemaName}`);
  }
});

test('resolveCodexBinary prefers newest Codex CLI across nvm/standalone/desktop installs and LocalSkillCatalog recovers from config reload errors', async t => {
  assert.ok(compareCodexSemver('0.171.0', '0.171.0-alpha.13') > 0);
  assert.ok(compareCodexSemver('0.171.0-alpha.13', '0.171.0-alpha.2') > 0);
  assert.ok(compareCodexSemver('0.171.0-alpha.13', '0.162.1') > 0);
  assert.equal(compareCodexSemver('0.171.0', '0.171.0'), 0);

  const root = mkdtempSync(join(tmpdir(), 'codex-bin-and-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  const nvmBinDir = join(root, 'nvm', 'bin');
  const nvmPkgDir = join(root, 'nvm', 'lib', 'node_modules', '@openai', 'codex');
  const standaloneVerDir = join(home, '.codex', 'packages', 'standalone', '0.171.0');
  const localBinDir = join(home, '.local', 'bin');
  const macAppDir = join(root, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli');
  const macAppBin = join(macAppDir, 'CodexCLI.app', 'Contents', 'MacOS', 'codex');
  const brewBinDir = join(root, 'brew', 'bin');

  for (const d of [
    home, dataDir, repoDir, nvmBinDir, join(nvmPkgDir, 'bin'),
    join(standaloneVerDir, 'bin'), localBinDir, dirname(macAppBin), brewBinDir,
  ]) mkdirSync(d, { recursive: true });

  // 1. 构造三套不同版本的 Codex 安装：旧版 nvm 0.162.1（模拟排在 PATH 最前）、独立安装器 0.171.0、桌面端内置 0.171.0-alpha.13
  writeFileSync(join(nvmPkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.162.1' }));
  const oldCodexJs = join(nvmPkgDir, 'bin', 'codex.js');
  writeFileSync(oldCodexJs, [
    `#!${process.execPath}`,
    'const readline = require("node:readline");',
    'if (process.argv.includes("--version")) { console.log("codex-cli 0.162.1"); process.exit(0); }',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", line => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.id === 1) console.log(JSON.stringify({ id: 1, result: { userAgent: "codex/0.162.1" } }));',
    '  if (msg.id === 2) console.log(JSON.stringify({ id: 2, result: { data: [{ cwd: msg.params?.cwds?.[0] || "", skills: [], errors: [{ path: msg.params?.cwds?.[0] || "", message: "failed to reload config: config.toml:236:1: invalid type: map, expected a boolean" }] }] } }));',
    '});',
  ].join('\n'));
  chmodSync(oldCodexJs, 0o755);
  const nvmCodexLink = join(nvmBinDir, 'codex');
  symlinkSync(oldCodexJs, nvmCodexLink);

  writeFileSync(join(standaloneVerDir, 'codex-package.json'), JSON.stringify({ version: '0.171.0', entrypoint: 'bin/codex' }));
  const standaloneBin = join(standaloneVerDir, 'bin', 'codex');
  const skillFile = join(home, '.codex', 'skills', 'alpha-skill', 'SKILL.md');
  writeSkill(join(home, '.codex', 'skills'), 'alpha-skill', 'Alpha user skill');
  writeFileSync(standaloneBin, [
    `#!${process.execPath}`,
    'const readline = require("node:readline");',
    'if (process.argv.includes("--version")) { console.log("codex-cli 0.171.0"); process.exit(0); }',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", line => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.id === 1) console.log(JSON.stringify({ id: 1, result: { userAgent: "codex/0.171.0" } }));',
    `  if (msg.id === 2) console.log(JSON.stringify({ id: 2, result: { data: [{ cwd: msg.params?.cwds?.[0] || "", skills: [{ name: "alpha-skill", description: "Alpha user skill", path: ${JSON.stringify(skillFile)}, scope: "user", enabled: true }], errors: [] }] } }));`,
    '});',
  ].join('\n'));
  chmodSync(standaloneBin, 0o755);
  symlinkSync(standaloneVerDir, join(home, '.codex', 'packages', 'standalone', 'current'));
  const localCodexLink = join(localBinDir, 'codex');
  symlinkSync(join(home, '.codex', 'packages', 'standalone', 'current', 'bin', 'codex'), localCodexLink);

  writeFileSync(join(macAppDir, 'codex-package.json'), JSON.stringify({ version: '0.171.0-alpha.13', entrypoint: 'bin/codex' }));
  writeFileSync(macAppBin, `#!/bin/sh\necho "codex-cli 0.171.0-alpha.13"\n`);
  chmodSync(macAppBin, 0o755);

  const envWithStaleNvmFirst = {
    HOME: home,
    PATH: [nvmBinDir, localBinDir, dirname(process.execPath)].join(delimiter),
  };

  // PATH 里旧版 nvm 0.162.1 排在最前时，应自动选出新版独立安装器 0.171.0
  assert.equal(
    resolveCodexBinary(envWithStaleNvmFirst, { platform: 'darwin', includeMacAppBundles: true, macAppCandidates: [macAppBin] }),
    localCodexLink,
  );
  // 缺少独立安装器时，应选出 macOS 桌面端 0.171.0-alpha.13 而非旧版 nvm 0.162.1
  const envWithoutStandalone = { HOME: join(root, 'other-home'), PATH: nvmBinDir };
  assert.equal(
    resolveCodexBinary(envWithoutStandalone, { platform: 'darwin', includeMacAppBundles: true, macAppCandidates: [macAppBin] }),
    macAppBin,
  );
  // 若 PATH 中存在更高版本（无静态清单，经 --version 识别为 0.180.0），应优先选出 0.180.0
  const brewCodex = join(brewBinDir, 'codex');
  writeFileSync(brewCodex, '#!/bin/sh\necho "codex-cli 0.180.0"\n');
  chmodSync(brewCodex, 0o755);
  assert.equal(
    resolveCodexBinary({ HOME: home, PATH: [nvmBinDir, brewBinDir].join(delimiter) }, { platform: 'darwin', includeMacAppBundles: false }),
    brewCodex,
  );
  // resolveCodexCommand 仅对未限定路径的 bare "codex" 做解析，显式路径 / fixture 原样保留
  assert.deepEqual(
    resolveCodexCommand(['codex', 'app-server'], envWithStaleNvmFirst, { platform: 'darwin', includeMacAppBundles: false }),
    [localCodexLink, 'app-server'],
  );
  assert.deepEqual(
    resolveCodexCommand([process.execPath, '/tmp/fixture.cjs'], envWithStaleNvmFirst),
    [process.execPath, '/tmp/fixture.cjs'],
  );

  // 2. 真实子进程端到端：不传 probeCodex / codexCommand，直接走 LocalSkillCatalog.warm 应命中 0.171.0 并成功扫出技能
  const catalogLive = new LocalSkillCatalog(join(dataDir, 'live'), { env: envWithStaleNvmFirst });
  t.after(() => catalogLive.stop());
  await catalogLive.warm(['codex'], repoDir);
  const project = { id: 'p', name: '偃师', workspaceDir: repoDir };
  const liveSnap = catalogLive.snapshot({ engines: ['codex'], projects: [project], selectedProjectId: 'p' });
  assert.ok(liveSnap.skills.some(s => s.engine === 'codex' && s.name === 'alpha-skill'), 'real warm picks 0.171.0 over stale nvm 0.162.1');
  assert.equal(liveSnap.diagnostics.length, 0);

  // 3. 当 skills/list 仍因 config.toml 重载失败返回 skills=[] + errors 时：自动回落磁盘扫描并保留诊断提示
  const fbHome = join(root, 'fb-home');
  const fbRepo = join(root, 'fb-repo');
  mkdirSync(join(fbHome, '.codex', 'skills'), { recursive: true });
  mkdirSync(fbRepo, { recursive: true });
  writeSkill(join(fbRepo, '.agents', 'skills'), 'repo-agents-skill', 'Repo .agents skill');
  writeSkill(join(fbRepo, '.codex', 'skills'), 'repo-codex-skill', 'Repo .codex skill');
  const sharedTarget = writeSkill(join(fbHome, '.agents', 'skills'), 'disabled-link-skill', 'Disabled via symlink path');
  symlinkSync(sharedTarget, join(fbHome, '.codex', 'skills', 'disabled-link-skill'));
  writeSkill(join(fbHome, '.codex', 'skills'), 'enabled-user-skill', 'Enabled user skill');
  writeSkill(join(fbHome, '.codex', 'skills', '.system'), 'builtin-system-skill', 'Builtin system skill');
  writeFileSync(join(fbHome, '.codex', 'config.toml'), [
    '[[skills.config]]',
    `path = "${join(fbHome, '.codex', 'skills', 'disabled-link-skill', 'SKILL.md')}"`,
    'enabled = false',
    '',
    '[features.async_compaction]',
    'enabled = true',
  ].join('\n'));

  const fbProject = { id: 'fb', name: 'Fallback', workspaceDir: fbRepo };
  const catalogFallback = new LocalSkillCatalog(join(dataDir, 'fallback'), {
    env: { HOME: fbHome },
    probeCodex: async () => ({
      skills: [],
      errors: [{ path: fbRepo, message: 'failed to reload config: config.toml:236:1: invalid type: map, expected a boolean' }],
    }),
  });
  t.after(() => catalogFallback.stop());
  await catalogFallback.warm(['codex'], fbRepo);

  const fbSnap = catalogFallback.snapshot({ engines: ['codex'], projects: [fbProject], selectedProjectId: 'fb' });
  assert.ok(fbSnap.skills.some(s => s.engine === 'codex' && s.name === 'repo-agents-skill' && s.scope === 'project' && s.origin === 'project_repo'));
  assert.ok(fbSnap.skills.some(s => s.engine === 'codex' && s.name === 'repo-codex-skill' && s.scope === 'project' && s.origin === 'project_repo'));
  assert.ok(fbSnap.skills.some(s => s.engine === 'codex' && s.name === 'enabled-user-skill' && s.scope === 'user' && s.origin === 'user_installed' && s.enabled));
  // 管理视图隐藏内置 .system 技能，但完整目录与 / 补全菜单仍完整保留（Q2=A, Q3=A）
  assert.equal(fbSnap.skills.some(s => s.engine === 'codex' && s.name === 'builtin-system-skill'), false);
  const fbFullSnap = catalogFallback.snapshot({ engines: ['codex'], projects: [fbProject], selectedProjectId: 'fb', includeBuiltin: true });
  assert.ok(fbFullSnap.skills.some(s => s.engine === 'codex' && s.name === 'builtin-system-skill' && s.scope === 'builtin' && s.origin === 'agent_builtin'));
  const disabledLink = fbSnap.skills.find(s => s.engine === 'codex' && s.name === 'disabled-link-skill');
  assert.ok(disabledLink, 'symlinked skill discovered in fallback');
  assert.equal(disabledLink.enabled, false, 'symlinked skill respects [[skills.config]] disabled path in config.toml');
  assert.ok(
    fbSnap.diagnostics.some(d => d.engine === 'codex' && d.message.includes('failed to reload config')),
    'original reload config diagnostic must be preserved alongside fallback skills',
  );
  const fbSlash = catalogFallback.slashCatalog({ engine: 'codex', scope: 'session', project: fbProject });
  assert.ok(fbSlash.skills.some(s => s.name === 'enabled-user-skill'));
  assert.ok(fbSlash.skills.some(s => s.name === 'builtin-system-skill'), 'slash catalog preserves built-in skills per Q3=A');
  assert.equal(fbSlash.skills.some(s => s.name === 'disabled-link-skill'), false);

  // 对照：若 skills/list 无报错且确实为空，不应伪造回落技能
  const catalogEmptyOk = new LocalSkillCatalog(join(dataDir, 'empty-ok'), {
    env: { HOME: fbHome },
    probeCodex: async () => ({ skills: [], errors: [] }),
  });
  t.after(() => catalogEmptyOk.stop());
  await catalogEmptyOk.warm(['codex'], fbRepo);
  const emptySnap = catalogEmptyOk.snapshot({ engines: ['codex'], projects: [fbProject], selectedProjectId: 'fb' });
  assert.equal(emptySnap.skills.length, 0);
  const emptyFullSnap = catalogEmptyOk.snapshot({ engines: ['codex'], projects: [fbProject], selectedProjectId: 'fb', includeBuiltin: true });
  const nonBundled = emptyFullSnap.skills.filter(s => s.name !== 'collab-verify' && s.name !== 'collab-dual-review');
  assert.equal(nonBundled.length, 0);
  assert.equal(emptySnap.diagnostics.length, 0);
});

test('Claude XML command/skill replay matches inbox prompts, maintenance commands, attachments, hook fallback, and ignores meta entries', () => {
  // 1. parseClaudeCommandEnvelope 边界核对
  assert.deepEqual(
    parseClaudeCommandEnvelope('<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>现在会话交接能否做成本会话交接？</command-args>'),
    { name: 'grill-me', displayName: '/grill-me', args: '现在会话交接能否做成本会话交接？' },
  );
  assert.deepEqual(
    parseClaudeCommandEnvelope('<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>'),
    { name: 'compact', displayName: '/compact', args: '' },
  );
  assert.deepEqual(
    parseClaudeCommandEnvelope('<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>'),
    { name: 'grill-me', displayName: '/grill-me', args: '' },
  );
  assert.deepEqual(
    parseClaudeCommandEnvelope('<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args/>'),
    { name: 'compact', displayName: '/compact', args: '' },
  );
  assert.deepEqual(
    parseClaudeCommandEnvelope('<command-name>/compact</command-name>\n<command-args />'),
    { name: 'compact', displayName: '/compact', args: '' },
  );
  assert.equal(parseClaudeCommandEnvelope('<command-name>/compact</command-name><command-args foo="1"/>'), undefined);
  assert.deepEqual(
    parseClaudeCommandEnvelope('<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>检查 <command-args>x</command-args> 边界</command-args>'),
    { name: 'grill-me', displayName: '/grill-me', args: '检查 <command-args>x</command-args> 边界' },
  );
  assert.equal(parseClaudeCommandEnvelope('请帮我解析 <command-name>/grill-me</command-name> 标签'), undefined);
  assert.equal(parseClaudeCommandEnvelope('<command-name>/grill-me</command-name> 后面还有正文'), undefined);

  // 2. 追问中触发 /grill-me 技能（Claude 2.1.x 真实 XML 回显 + isMeta 展开）不滞留 pendingInputs
  const grillPrompt = '/grill-me 现在会话交接不可以在本会话能交接，能否做成本会话交接。先讨论一个方案。';
  const grillWithAttachment = withAttachmentNote('/grill-me\n看下这两张截图', [
    { id: 'a'.repeat(64), name: 'ui.png', mediaType: 'image/png', size: 2048, kind: 'image', path: '/tmp/ui.png' },
  ]);
  const entries = [
    { seq: 1, kind: 'prompt', at: '2026-11-26T07:00:00.000Z', text: '初始任务', line: claudeUserLine('阶段：session\n任务：初始任务') },
    { seq: 2, at: '2026-11-26T07:36:38.259Z', text: grillPrompt, skills: [{ name: 'grill-me', scope: 'project' }], line: claudeUserLine(grillPrompt) },
    { seq: 3, at: '2026-11-26T07:43:39.000Z', text: '按推荐方案继续', line: claudeUserLine('按推荐方案继续') },
    { seq: 4, kind: 'command', commandName: 'compact', at: '2026-11-26T07:45:00.000Z', text: '/compact', line: claudeUserLine('/compact') },
    { seq: 5, kind: 'command', commandName: 'cost', at: '2026-11-26T07:45:10.000Z', text: '/cost', line: claudeUserLine('/cost') },
    { seq: 6, kind: 'command', commandName: 'clear', at: '2026-11-26T07:45:20.000Z', text: '/clear', line: claudeUserLine('/clear') },
    {
      seq: 7,
      at: '2026-11-26T07:46:00.000Z',
      text: '/grill-me\n看下这两张截图',
      skills: [{ name: 'grill-me', scope: 'project' }],
      attachments: [{ id: 'a'.repeat(64), name: 'ui.png', mediaType: 'image/png', size: 2048, kind: 'image' }],
      line: claudeUserLine(grillWithAttachment),
    },
    { seq: 8, at: '2026-11-26T07:47:00.000Z', text: '/grill-me 插件命名空间回退', skills: [{ name: 'grill-me', scope: 'plugin' }], line: claudeUserLine('/grill-me 插件命名空间回退') },
    { seq: 9, at: '2026-11-26T07:48:00.000Z', text: '请帮我解析 <command-name>/grill-me</command-name> 标签', line: claudeUserLine('请帮我解析 <command-name>/grill-me</command-name> 标签') },
  ];

  const log = [
    entries[0].line,
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 200 }, content: [{ type: 'text', text: '第一轮完成\n\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 800, result: '第一轮完成\n\n状态：完成', modelUsage: { 'claude-opus-5-5': { contextWindow: 1000000 } } }),
    // Round 2: /grill-me XML replay + isMeta 技能正文
    JSON.stringify({
      type: 'control_request',
      request_id: 'hook-2',
      request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: grillPrompt } },
    }),
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: `<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>现在会话交接不可以在本会话能交接，能否做成本会话交接。先讨论一个方案。</command-args>`,
      },
      isReplay: true,
    }),
    JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /Users/test/.claude/skills/grill-me' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '先问两个问题。\n\n状态：等你回答' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, result: '先问两个问题。\n\n状态：等你回答' }),
    // Round 3: 普通追问
    entries[2].line,
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '收到，继续细化。\n\n状态：等你回答' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 900, result: '收到，继续细化。\n\n状态：等你回答' }),
    // 维护命令 1: /compact XML 回显
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>' }, isReplay: true }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 48000, post_tokens: 12000 } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Compacted conversation.' }),
    // 维护命令 2: /cost XML 回显 + <local-command-stdout> 输出 + 空 result
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<command-name>/cost</command-name>\n<command-message>cost</command-message>\n<command-args></command-args>' }, isReplay: true }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<local-command-caveat>Caveat: local command</local-command-caveat>' }, isMeta: true }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Total cost: $0.42</local-command-stdout>' } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '' }),
    // 维护命令 3: /clear XML 回显（应归零上下文计数）
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>' }, isReplay: true }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '' }),
    // Round 4: 换行参数 + 附件说明的 /grill-me XML 回显
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: `<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>${grillWithAttachment.slice('/grill-me\n'.length)}</command-args>`,
      },
      isReplay: true,
    }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 500, result: '已看图。\n\n状态：等你回答' }),
    // Round 5: 插件命名空间改写（/grill-me -> /my-plugin:grill-me），通过 UserPromptSubmit hook 回退匹配
    JSON.stringify({
      type: 'control_request',
      request_id: 'hook-8',
      request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: '/grill-me 插件命名空间回退' } },
    }),
    JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: '<command-message>my-plugin:grill-me</command-message>\n<command-name>/my-plugin:grill-me</command-name>\n<command-args>插件命名空间回退</command-args>',
      },
      isReplay: true,
    }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 400, result: '命名空间已匹配。\n\n状态：等你回答' }),
    // Round 6: 普通文本里讨论 <command-name> 标签，按精确原文匹配，不被误解析
    entries[8].line,
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 300, result: '已排查。\n\n状态：完成' }),
  ].join('\n');

  const parsed = parseSessionRounds(log, entries, 9);
  assert.equal(parsed.pendingInputs.length, 0, 'all prompt & skill entries must match and leave zero pendingInputs');
  assert.equal(parsed.rounds.length, 6, 'maintenance commands must not create extra business rounds');
  assert.equal(parsed.rounds[1].inputs.length, 1);
  assert.equal(parsed.rounds[1].inputs[0].seq, 2);
  assert.equal(parsed.rounds[1].inputs[0].text, grillPrompt);
  assert.deepEqual(parsed.rounds[1].inputs[0].skills, [{ name: 'grill-me', scope: 'project' }]);
  assert.equal(parsed.rounds[1].state, 'question');
  assert.equal(parsed.rounds[3].inputs[0].seq, 7);
  assert.equal(parsed.rounds[3].inputs[0].text, '/grill-me\n看下这两张截图');
  assert.equal(parsed.rounds[3].inputs[0].attachments?.length, 1);
  assert.equal(parsed.rounds[4].inputs[0].seq, 8);
  assert.equal(parsed.rounds[4].inputs[0].text, '/grill-me 插件命名空间回退');
  assert.equal(parsed.rounds[5].inputs[0].seq, 9);
  assert.equal(parsed.rounds[5].state, 'review');
  assert.deepEqual(parsed.contextUsage, { usedTokens: 0, contextWindowTokens: 1000000, source: 'claude' }, '/clear XML replay must reset contextUsage');

  const events = buildSessionSystemEvents('claude-code', log, entries, 9, parsed.rounds);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map(e => [e.command, e.status, e.afterRound]), [
    ['compact', 'ok', 3],
    ['cost', 'ok', 3],
    ['clear', 'ok', 3],
  ]);
  assert.equal(events[0].detail, 'Compacted conversation.');
  assert.equal(events[1].detail, 'Total cost: $0.42');
});

test('Claude XML replay review regressions: prompt guard, two-pass attachment precedence, hook lifecycle/compatibility, and compact summaries', () => {
  // 1. 两趟匹配：不带附件的精确 rawCandidate 优先于带附件条目的 entry.text 回退；且永不误吞 kind: 'prompt'
  const withAttBody = withAttachmentNote('/grill-me 讨论方案', [
    { id: 'b'.repeat(64), name: 'spec.png', mediaType: 'image/png', size: 1024, kind: 'image', path: '/tmp/spec.png' },
  ]);
  const twoPassEntries = [
    { seq: 1, kind: 'prompt', at: '2026-11-26T08:00:00.000Z', text: '/grill-me 讨论方案', line: claudeUserLine('阶段：session\n目标：/grill-me 讨论方案') },
    {
      seq: 2,
      at: '2026-11-26T08:01:00.000Z',
      text: '/grill-me 讨论方案',
      attachments: [{ id: 'b'.repeat(64), name: 'spec.png', mediaType: 'image/png', size: 1024, kind: 'image' }],
      line: claudeUserLine(withAttBody),
    },
    { seq: 3, at: '2026-11-26T08:02:00.000Z', text: '/grill-me 讨论方案', line: claudeUserLine('/grill-me 讨论方案') },
  ];
  const bareReplayLog = [
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: '<command-message>grill-me</command-message>\n<command-name>/grill-me</command-name>\n<command-args>讨论方案</command-args>' },
      isReplay: true,
    }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '收到。\n\n状态：等你回答' }),
  ].join('\n');
  const twoPassParsed = parseSessionRounds(bareReplayLog, twoPassEntries, 3);
  assert.equal(twoPassParsed.rounds[0].inputs[0].seq, 3, 'exact rawCandidate match must beat earlier attachment entry.text fallback and prompt entry');
  assert.deepEqual(twoPassParsed.pendingInputs.map(i => i.seq), [1, 2]);

  // 仅有 kind: 'prompt' 时，不能通过 entry.text 误匹配到首轮包裹提示词
  const promptOnlyParsed = parseSessionRounds(bareReplayLog, [twoPassEntries[0]], 1);
  assert.equal(promptOnlyParsed.rounds[0].inputs.length, 0);
  assert.deepEqual(promptOnlyParsed.pendingInputs.map(i => i.seq), [1]);

  // 2. 残留 UserPromptSubmit hook 不得跨命令误配，且在未命中回显后立即消费清空；isCompactSummary / isVisibleInTranscriptOnly 被过滤
  const hookEntries = [
    { seq: 1, kind: 'prompt', at: '2026-11-26T08:00:00.000Z', text: '初始任务', line: claudeUserLine('初始任务') },
    { seq: 2, at: '2026-11-26T08:01:00.000Z', text: '/grill-me 讨论方案', line: claudeUserLine('/grill-me 讨论方案') },
    { seq: 3, kind: 'command', commandName: 'compact', at: '2026-11-26T08:02:00.000Z', text: '/compact', line: claudeUserLine('/compact') },
  ];
  const staleHookLog = [
    hookEntries[0].line,
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '第一轮完成。\n\n状态：完成' }),
    // hook 触发后紧跟一个不相干的命令回显，hookPrompt 不得跨命令强行吞掉 seq: 2
    JSON.stringify({
      type: 'control_request',
      request_id: 'hook-stale',
      request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit', prompt: '/grill-me 讨论方案' } },
    }),
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: '<command-name>/other-cmd</command-name>\n<command-args>无关参数</command-args>' },
      isReplay: true,
    }),
    // 紧接着执行 /compact（自闭合 <command-args/>）并产生 isCompactSummary 合成 user 消息
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args/>' },
      isReplay: true,
    }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 50000, post_tokens: 9000 } }),
    JSON.stringify({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation...' } }),
    JSON.stringify({ type: 'user', isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'Transcript-only summary note' } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Compacted.' }),
  ].join('\n');
  const staleHookParsed = parseSessionRounds(staleHookLog, hookEntries, 3);
  assert.equal(staleHookParsed.rounds.length, 1, 'compact turn and synthetic summaries must not create extra business rounds');
  assert.deepEqual(staleHookParsed.pendingInputs.map(i => i.seq), [2], 'incompatible stale hook must not wrongly consume /grill-me');

  const staleHookEvents = buildSessionSystemEvents('claude-code', staleHookLog, hookEntries, 3, staleHookParsed.rounds);
  assert.equal(staleHookEvents.length, 1);
  assert.equal(staleHookEvents[0].command, 'compact');
  assert.equal(staleHookEvents[0].status, 'ok');
  assert.equal(staleHookEvents[0].detail, 'Compacted.');
});

test('Claude local commands without an input echo bind to their inbox commands and never become rounds', () => {
  // 事件形状取自真实 Claude 2.1.311（scripts/probes/cockpit/claude-local-commands.mjs 与 2026-11-26 的会话日志）：
  // 本地命令不回显输入、不触发 UserPromptSubmit，/context 只有 <synthetic> 回复，/compact 之后会重放上一条消息。
  const hook = id => JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id: 'cockpit-snapshot-prompt', input: { hook_event_name: 'UserPromptSubmit' } } });
  const line = text => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '' });
  const synthetic = text => JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: null, local_command_source: `<local-command-stdout>${text}</local-command-stdout>` });
  const entries = [
    { seq: 1, kind: 'prompt', at: '2026-11-26T11:00:00.000Z', text: '第 1 轮', line: line('第 1 轮') },
    { seq: 2, kind: 'command', commandName: 'context', at: '2026-11-26T11:10:00.000Z', text: '/context', line: line('/context') },
    { seq: 3, kind: 'command', commandName: 'compact', at: '2026-11-26T11:35:22.000Z', text: '/compact', line: line('/compact') },
    { seq: 4, kind: 'prompt', at: '2026-11-26T11:50:00.000Z', text: '第 2 轮', line: line('第 2 轮') },
    { seq: 5, kind: 'command', commandName: 'compact', at: '2026-11-26T11:55:00.000Z', text: '/compact', line: line('/compact') },
  ];
  const log = [
    hook('h1'), JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第 1 轮' }] }, isReplay: true }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: '完成\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', result: '完成\n状态：完成' }),
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }), synthetic('## Context Usage'),
    JSON.stringify({ type: 'result', subtype: 'success', result: '## Context Usage' }),
    JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting' }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 354194, post_tokens: 14063 } }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation.' }, isSynthetic: true }),
    synthetic('## Context Usage'),
    JSON.stringify({ type: 'user', message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' }, isReplay: true }),
    JSON.stringify({ type: 'result', subtype: 'success', result: '' }),
    hook('h2'), JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第 2 轮' }] }, isReplay: true }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: '第二轮\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', result: '第二轮\n状态：完成' }),
  ].join('\n');
  const parsed = parseSessionRounds(log, entries, 5);
  assert.deepEqual(parsed.rounds.map(round => [round.number, round.inputs.map(input => input.seq), round.state]), [[1, [1], 'review'], [2, [4], 'review']]);
  assert.equal(parsed.contextUsage?.usedTokens > 0, true);
  const live = buildSessionSystemEvents('claude-code', log, entries, 5, parsed.rounds);
  assert.deepEqual(live.map(event => [event.seq, event.status, event.detail]), [[2, 'ok', '## Context Usage'], [3, 'ok', 'Compacted'], [5, 'running', undefined]]);
  // 尝试已结束（relay 退出、会话中断）后，还没执行的命令不再显示「正在…」
  const ended = buildSessionSystemEvents('claude-code', log, entries, 5, parsed.rounds, true);
  assert.deepEqual(ended.map(event => [event.seq, event.status, event.summary]), [[2, 'ok', '已获取上下文占用'], [3, 'ok', '已压缩上下文'], [5, 'failed', '压缩上下文失败']]);
  assert.equal(ended[2].detail, '会话在命令完成前已结束');
});

test('LocalSkillCatalog management projection excludes all agent/system/Armil builtins while keeping full catalog, slash menu, and non-native engine guard', async t => {
  const root = mkdtempSync(join(tmpdir(), 'skills-projection-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  // 1. agy builtin + 坏内置诊断 + 用户软链到 builtin 目录 + 外部安装 + 项目技能
  const agyBuiltinDir = writeSkill(join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'), 'agy-guide', 'Antigravity builtin guide');
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills', 'broken-builtin'), { recursive: true });
  writeSkill(join(home, '.agents', 'skills'), 'external-tdd', 'External TDD skill');
  symlinkSync(agyBuiltinDir, join(home, '.agents', 'skills', 'linked-builtin'));
  // 同名用户技能覆盖 agy 内置技能，检验投影清理 shadows 不改底层缓存
  writeSkill(join(home, '.gemini', 'config', 'skills'), 'agy-guide', 'User override guide');
  writeSkill(join(repoDir, '.agents', 'skills'), 'repo-release', 'Project release skill');

  // 2. Claude 外部插件 + 用户技能 + initCommands 中的 bundled/builtin/未验证命令
  const pluginRoot = join(home, '.claude', 'plugins', 'cache', 'ext-plug');
  writeSkill(join(pluginRoot, 'skills'), 'ext-plug:deploy', 'External plugin skill');
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { 'ext-plug@market': [{ installPath: pluginRoot }] } }),
  );
  writeSkill(join(home, '.claude', 'skills'), 'claude-ext', 'Claude user external skill');

  // 3. Codex：system/admin 带 pluginId 仍判 builtin；user/repo/第三方 plugin 保留
  const codexUser = writeSkill(join(home, '.codex', 'skills'), 'codex-ext', 'Codex external skill');
  const codexSys = writeSkill(join(home, '.codex', 'skills', '.system'), 'skill-creator', 'Codex bundled system skill');

  const project = { id: 'p1', name: '偃师', workspaceDir: repoDir };
  const catalog = new LocalSkillCatalog(dataDir, {
    env: { HOME: home },
    probeCodex: async () => ({
      skills: [
        { name: 'codex-ext', description: 'Codex external skill', path: join(codexUser, 'SKILL.md'), scope: 'user', enabled: true },
        { name: 'skill-creator', description: 'Codex bundled system skill', path: join(codexSys, 'SKILL.md'), scope: 'system', pluginId: 'openai-bundled', enabled: true },
        { name: 'admin-policy', description: 'Admin enforced skill', path: join(codexSys, 'SKILL.md'), scope: 'admin', pluginId: 'enterprise', enabled: true },
        { name: 'community-helper', description: 'Third-party plugin skill', path: join(codexUser, 'SKILL.md'), scope: 'user', pluginId: 'community-pack', enabled: true },
      ],
      errors: [],
    }),
    probeClaude: async () => ({
      commands: [
        { name: 'simplify', description: 'Simplify code (bundled)' },
        { name: 'claude:internal-helper', description: 'Built-in namespaced helper' },
        { name: 'mystery:unverified', description: 'Unverified namespace command' },
        { name: 'myns:user-helper', description: 'User custom namespaced command (user)' },
        { name: 'ext-plug:extra', description: 'Verified plugin command (plugin:ext-plug)' },
      ],
    }),
  });
  t.after(() => catalog.stop());

  await catalog.warm(['claude-code', 'codex', 'agy', 'cursor', 'opencode'], repoDir);

  const managed = catalog.snapshot({ engines: ['claude-code', 'codex', 'agy'], projects: [project], selectedProjectId: 'p1' });
  const full = catalog.snapshot({ engines: ['claude-code', 'codex', 'agy'], projects: [project], selectedProjectId: 'p1', includeBuiltin: true });

  // 管理视图彻底排除全部 builtin / system / Armil 内置 / 软链指向内置 / 未验证命名空间
  assert.equal(managed.skills.some(s => s.scope === 'builtin'), false);
  assert.equal(managed.skills.some(s => s.name === 'collab-verify' || s.name === 'collab-dual-review'), false);
  assert.equal(managed.skills.some(s => s.name === 'linked-builtin'), false, 'symlink pointing to builtin dir must be excluded from management');
  assert.equal(managed.skills.some(s => s.name === 'skill-creator' || s.name === 'admin-policy'), false, 'Codex system/admin with pluginId must still be excluded');
  assert.equal(managed.skills.some(s => s.name === 'simplify' || s.name === 'claude:internal-helper' || s.name === 'mystery:unverified'), false);
  assert.equal(managed.diagnostics.some(d => d.path.includes('broken-builtin')), false, 'builtin directory diagnostics hidden from management view');

  // 管理视图保留：用户全局外部安装 + 第三方插件 + 项目仓库技能
  assert.ok(managed.skills.some(s => s.engine === 'agy' && s.name === 'external-tdd' && s.origin === 'user_installed'));
  assert.ok(managed.skills.some(s => s.engine === 'agy' && s.name === 'repo-release' && s.origin === 'project_repo'));
  assert.ok(managed.skills.some(s => s.engine === 'claude-code' && s.name === 'claude-ext' && s.origin === 'user_installed'));
  assert.ok(managed.skills.some(s => s.engine === 'claude-code' && s.name === 'myns:user-helper' && s.origin === 'user_installed' && s.scope === 'user'), 'P2-R06: explicit (user) tag beats colon plugin inference');
  assert.ok(managed.skills.some(s => s.engine === 'claude-code' && s.name === 'ext-plug:deploy' && s.origin === 'third_party_plugin'));
  assert.ok(managed.skills.some(s => s.engine === 'claude-code' && s.name === 'ext-plug:extra' && s.origin === 'third_party_plugin'));
  assert.ok(managed.skills.some(s => s.engine === 'codex' && s.name === 'codex-ext' && s.origin === 'user_installed'));
  assert.ok(managed.skills.some(s => s.engine === 'codex' && s.name === 'community-helper' && s.origin === 'third_party_plugin'));

  // 投影清理 shadows 引用但不污染完整底层缓存
  const managedOverride = managed.skills.find(s => s.engine === 'agy' && s.name === 'agy-guide');
  assert.ok(managedOverride);
  assert.equal(managedOverride.shadows, undefined, 'shadows pointing only to hidden builtins are pruned in managed view');
  const fullOverride = full.skills.find(s => s.engine === 'agy' && s.name === 'agy-guide' && s.scope === 'user');
  assert.ok(fullOverride?.shadows?.some(ref => ref.scope === 'builtin'), 'full cached catalog retains intact shadowing metadata');

  // / 菜单保持现状可用（含内置技能，Q3=A；含 Claude bundled 与命名空间命令基线零回归）
  const agySlash = catalog.slashCatalog({ engine: 'agy', scope: 'session', project });
  assert.ok(agySlash.skills.some(s => s.name === 'collab-verify'));
  const codexSlash = catalog.slashCatalog({ engine: 'codex', scope: 'session', project });
  assert.ok(codexSlash.skills.some(s => s.name === 'skill-creator'));
  const claudeSlash = catalog.slashCatalog({ engine: 'claude-code', scope: 'session', project });
  assert.ok(claudeSlash.skills.some(s => s.name === 'simplify'), 'Claude (bundled) command stays available in / menu');
  assert.ok(claudeSlash.skills.some(s => s.name === 'claude:internal-helper'), 'Claude namespaced command stays available in / menu');

  // P1-12: 仅禁用 Codex 内置技能时，轮询 skillVersion（完整目录口径）必须变化以驱逐桌面 / 菜单缓存
  const beforeVer = catalog.engineSkillCounts('codex', project)?.skillVersion;
  const fullCollab = full.skills.find(s => s.engine === 'codex' && s.name === 'collab-verify');
  assert.ok(fullCollab);
  await catalog.toggleSkill({ engine: 'codex', skillId: fullCollab.id, enabled: false, engines: ['claude-code', 'codex', 'agy'], projects: [project], selectedProjectId: 'p1' });
  const afterVer = catalog.engineSkillCounts('codex', project)?.skillVersion;
  assert.notEqual(afterVer, beforeVer, 'toggling builtin skill must invalidate engineSkillCounts().skillVersion for / menu');

  // P2-01: 仅 SKILL.md 软链接到 Armil 内置技能，仍判 armil_bundled（隐藏于管理视图，且继承 codexHiddenSkills 偏好）
  const entryLinkDir = join(home, '.codex', 'skills', 'alias-verify');
  mkdirSync(entryLinkDir, { recursive: true });
  symlinkSync(join(process.cwd(), 'agent', 'skills', 'collab-verify', 'SKILL.md'), join(entryLinkDir, 'SKILL.md'));
  const claudeCmdDir = join(home, '.claude', 'commands');
  mkdirSync(claudeCmdDir, { recursive: true });
  symlinkSync(join(process.cwd(), 'agent', 'skills', 'collab-verify', 'SKILL.md'), join(claudeCmdDir, 'alias-cmd.md'));

  const catalogDisk = new LocalSkillCatalog(dataDir, { env: { HOME: home } });
  t.after(() => catalogDisk.stop());
  const managedDisk = catalogDisk.snapshot({ engines: ['claude-code', 'codex'], projects: [project], selectedProjectId: 'p1' });
  assert.equal(managedDisk.skills.some(s => s.originPath === entryLinkDir), false, 'SKILL.md symlink to armil builtin must be hidden from management view');
  assert.equal(managedDisk.skills.some(s => s.originPath === join(claudeCmdDir, 'alias-cmd.md')), false, 'Claude command symlink to armil builtin must be hidden from management view');
  const fullDisk = catalogDisk.snapshot({ engines: ['codex'], projects: [project], selectedProjectId: 'p1', includeBuiltin: true });
  const linkedVerify = fullDisk.skills.find(s => s.engine === 'codex' && s.name === 'collab-verify');
  assert.equal(linkedVerify?.hiddenInMenu, true, 'bundled skill hidden preference must apply even when discovered via symlink alias');

  // 非三家引擎守卫：不落入 agy/codex 分支
  assert.equal(catalog.engineSkillCounts('cursor', project), undefined);
  assert.equal(catalog.engineSkillCounts('opencode', project), undefined);
  const cursorSlash = catalog.slashCatalog({ engine: 'cursor', scope: 'session', project });
  assert.deepEqual(cursorSlash.skills, []);
  assert.deepEqual(cursorSlash.commands.map(c => c.name), ['model', 'effort', 'mode']);
});
