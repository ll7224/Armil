import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { DEFAULT_AGENT_CATALOG } from '../src/task-center/engines/index.ts';
import { BRAND_ICON_PATHS, renderBrandIcon, resolveBrandIconKey } from '../desktop/src/ui/brand-icons.ts';
import { agentEngineIcon } from '../desktop/src/ui/icons.ts';
import {
  collabChannelLabel,
  engineLabel,
  protocolDisplayLabel,
  safetyTierLabel,
  supportsGoalMode,
  supportsNativeResume,
} from '../desktop/src/cockpit.ts';
import { renderEnginesAccountsView } from '../desktop/src/ui/engines-accounts.ts';
import { EnginesAccountsController, splitCommandLine } from '../desktop/src/ui/engines-accounts-controller.ts';
import { composerAddControlHtml } from '../desktop/src/ui/composer-add-menu.ts';
import { collaborationComposerControlHtml } from '../desktop/src/ui/delegation-ui.ts';

test('MA-05 catalog completeness: all 33 presets satisfy schema, icon mapping, protocol, safety tier, and install hints', () => {
  const allSpecs = DEFAULT_AGENT_CATALOG.listAll();
  assert.ok(allSpecs.length >= 33, `expected >= 33 built-in presets, got ${allSpecs.length}`);
  const seenIds = new Set();
  for (const spec of allSpecs) {
    assert.ok(!seenIds.has(spec.id), `duplicate preset id: ${spec.id}`);
    seenIds.add(spec.id);
    assert.ok(spec.meta.displayName.trim().length > 0, `${spec.id} missing displayName`);
    assert.ok(spec.meta.shortName.trim().length > 0, `${spec.id} missing shortName`);
    assert.ok(['native', 'cn', 'global', 'oss'].includes(spec.meta.category), `${spec.id} invalid category ${spec.meta.category}`);
    assert.ok(['claude-stream', 'codex-rpc', 'acp', 'pi-rpc'].includes(spec.protocol), `${spec.id} invalid protocol ${spec.protocol}`);
    assert.ok(['L1-sandbox', 'L2-host-gate', 'L3-snapshot'].includes(spec.capabilities.collaboration.safetyTier), `${spec.id} invalid safetyTier`);
    assert.ok(spec.meta.installHint.command.trim().length > 0, `${spec.id} missing installHint.command`);
    assert.ok(spec.meta.installHint.docsUrl.startsWith('https://'), `${spec.id} docsUrl must be https`);
    assert.ok(DEFAULT_AGENT_CATALOG.has(spec.id), `${spec.id} missing from DEFAULT_AGENT_CATALOG`);

    // Monochrome currentColor SVG exists for both spec.meta.iconKey and spec.id, and never falls back to 'custom'
    const resolvedKey = resolveBrandIconKey(spec.meta.iconKey);
    assert.notEqual(resolvedKey, 'custom', `${spec.id} iconKey "${spec.meta.iconKey}" must map to a dedicated brand icon, not "custom"`);
    assert.equal(resolveBrandIconKey(spec.id), resolvedKey, `${spec.id} should resolve to the same brand icon key as spec.meta.iconKey "${spec.meta.iconKey}"`);
    assert.ok(BRAND_ICON_PATHS[resolvedKey], `${spec.id} iconKey "${spec.meta.iconKey}" missing in BRAND_ICON_PATHS`);
    const svg = agentEngineIcon(spec.meta.iconKey);
    assert.match(svg, /^<svg\b[^>]*viewBox="0 0 24 24"/);
    assert.match(svg, /currentColor/);
    assert.doesNotMatch(svg, /linearGradient|radialGradient/);
    assert.doesNotMatch(svg, /\bid="/, `${spec.id} icon SVG must not contain DOM id attributes that collide when rendered multiple times`);
  }

  // Explicitly verify all requested mainstream domestic + global + Pi/OMP agents exist
  for (const required of ['claude-code', 'codex', 'agy', 'dsh', 'codebuddy', 'mcode', 'zcode', 'qoder', 'qwen-code', 'kimi', 'mimo', 'iflow', 'trae', 'omp', 'pi', 'gemini-cli', 'opencode', 'cursor', 'copilot', 'grok', 'kiro', 'devin', 'droid', 'auggie', 'junie', 'vibe', 'muse', 'amp', 'cline', 'kilo', 'goose', 'hermes', 'openclaw']) {
    assert.ok(seenIds.has(required), `required agent "${required}" missing from presets`);
    assert.ok(engineLabel(required).length > 0);
  }
  assert.match(renderBrandIcon('custom:corp-agent'), /<svg\b/);
  assert.equal(engineLabel('custom:corp-agent'), 'corp-agent');
  assert.equal(supportsGoalMode({ goalMode: 'none' }), false);
  assert.equal(supportsGoalMode({ goalMode: 'native' }), true);
  assert.equal(supportsNativeResume({ nativeResume: 'none' }), false);
  assert.equal(supportsNativeResume({ nativeResume: 'native' }), true);
  // Pi / OMP honestly advertise L3-snapshot & ['auto'] permission mode
  const ompSpec = DEFAULT_AGENT_CATALOG.get('omp');
  const piSpec = DEFAULT_AGENT_CATALOG.get('pi');
  assert.equal(ompSpec.capabilities.collaboration.safetyTier, 'L3-snapshot');
  assert.deepEqual([...ompSpec.capabilities.permissionModes], ['auto']);
  assert.equal(ompSpec.capabilities.hostApproval, 'none');
  assert.equal(piSpec.capabilities.collaboration.safetyTier, 'L3-snapshot');
  // Quote-aware command splitting preserves paths with spaces
  assert.deepEqual(
    splitCommandLine('"/Applications/My Agent/bin/agent" --acp --tag \'hello world\''),
    ['/Applications/My Agent/bin/agent', '--acp', '--tag', 'hello world'],
  );
});

test('MA-04 View 1: Master-Detail Agents Center adapts between full-isolated and env-profiles, supports quick-enable and 3-tab discovery modal', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;

  const dshCaps = DEFAULT_AGENT_CATALOG.capabilitiesFor('dsh');
  const ompCaps = DEFAULT_AGENT_CATALOG.capabilitiesFor('omp');
  const claudeCaps = DEFAULT_AGENT_CATALOG.capabilitiesFor('claude-code');

  const engines = [
    {
      engine: 'claude-code', kind: 'native', displayName: 'Claude Code', shortName: 'Claude', iconKey: 'claude',
      protocol: 'claude-stream', category: 'native', safetyTier: claudeCaps.collaboration.safetyTier, capabilities: claudeCaps,
      enabled: true, installed: true, selectedPath: '/opt/homebrew/bin/claude', version: '2.1.44',
      activeAccountId: 'c1', rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
      installHint: { command: 'npm i -g @anthropic-ai/claude-code', docsUrl: 'https://claude.ai', note: '' },
      poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [{
        id: 'c1', engine: 'claude-code', kind: 'oauth', label: '工作主号', sortOrder: 0, enabled: true, active: true,
        routeKind: 'official', routeLabel: 'Max', secretConfigured: false, status: 'ready',
        quota: { windows: [{ label: '5h', usedPercent: 20 }] },
        createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
      }],
    },
    {
      engine: 'dsh', kind: 'preset-acp', displayName: 'DeepSeek DSH', shortName: 'DSH', iconKey: 'dsh',
      protocol: 'acp', category: 'cn', safetyTier: dshCaps.collaboration.safetyTier, capabilities: dshCaps,
      authHint: { command: 'dsh login', note: '登录 DeepSeek' },
      modelPrefs: { defaultModel: 'deepseek-reasoner', customModels: ['deepseek-reasoner', 'deepseek-chat'], hiddenModels: [] },
      enabled: true, installed: true, selectedPath: '/usr/local/bin/dsh', version: '0.4.2',
      rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
      installHint: { command: 'npm i -g @deepseek-ai/dsh', docsUrl: 'https://deepseek.com', note: '' },
      poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [{
        id: 'host_default:dsh', engine: 'dsh', kind: 'host_default', label: '本机默认环境', sortOrder: 0, enabled: true, active: true,
        routeKind: 'official', secretConfigured: false, status: 'ready',
        createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
      }],
    },
    {
      engine: 'omp', kind: 'preset-pi', displayName: 'OMP (oh-my-pi)', shortName: 'OMP', iconKey: 'omp',
      protocol: 'pi-rpc', category: 'oss', safetyTier: ompCaps.collaboration.safetyTier, capabilities: ompCaps,
      enabled: false, installed: true, selectedPath: '/opt/homebrew/bin/omp', version: '0.28.1',
      rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
      installHint: { command: 'npm i -g @oh-my-pi/omp', docsUrl: 'https://github.com/can1357/oh-my-pi', note: '' },
      poolSummary: { total: 0, enabled: 0, ready: 0, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [],
    },
  ];

  const calls = [];
  const fakeClient = {
    baseUrl: 'http://127.0.0.1:7420',
    cockpitEngines: async () => ({ engines }),
    cockpitCatalog: async () => ({
      items: [
        {
          engine: 'dsh', displayName: 'DeepSeek DSH', shortName: 'DSH', iconKey: 'dsh', category: 'cn', protocol: 'acp',
          safetyTier: dshCaps.collaboration.safetyTier, capabilities: dshCaps,
          installHint: { command: 'npm i -g @deepseek-ai/dsh', docsUrl: 'https://deepseek.com', note: '' },
          installed: true, enabled: true,
        },
        {
          engine: 'zcode', displayName: 'ZCode', shortName: 'ZCode', iconKey: 'zcode', category: 'cn', protocol: 'acp',
          safetyTier: 'L2-host-gate', capabilities: dshCaps,
          installHint: { command: 'npm i -g @zhipu-ai/zcode', docsUrl: 'https://open.bigmodel.cn', note: '' },
          installPrereq: { manager: 'npm', binary: 'npm', available: true, detail: 'npm 已就绪' },
          installed: false, enabled: false,
        },
      ],
      registry: {
        source: 'fallback',
        registryUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
        items: [{ id: 'gemini-cli', name: 'Gemini CLI', description: 'Google ACP Agent', suggestedCommand: ['gemini', '--acp'], protocol: 'acp', source: 'acp-registry' }],
      },
    }),
    updateCockpitEngine: async (eng, patch) => {
      calls.push({ op: 'updateEngine', eng, patch });
      const target = engines.find(e => e.engine === eng);
      if (target && patch.enabled !== undefined) target.enabled = patch.enabled;
      return { engine: target, engines };
    },
    installCockpitEngine: async eng => {
      calls.push({ op: 'installEngine', eng });
      return {
        install: {
          installId: 'inst_zcode',
          engine: eng,
          displayName: 'ZCode',
          command: 'npm i -g @zhipu-ai/zcode',
          manager: 'npm',
          status: 'running',
          stage: '正在安装 ZCode…',
          outputTail: '$ npm i -g @zhipu-ai/zcode',
          startedAt: '2026-12-12T00:00:00Z',
        },
      };
    },
    getCockpitInstall: async installId => {
      calls.push({ op: 'pollInstall', installId });
      const created = {
        engine: 'zcode', kind: 'preset-acp', displayName: 'ZCode', shortName: 'ZCode', iconKey: 'zcode',
        protocol: 'acp', category: 'cn', safetyTier: 'L2-host-gate', capabilities: dshCaps,
        enabled: true, installed: true, selectedPath: '/usr/local/bin/zcode', version: '1.2.0',
        rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
        installHint: { command: 'npm i -g @zhipu-ai/zcode', docsUrl: 'https://open.bigmodel.cn', note: '' },
        poolSummary: { total: 0, enabled: 0, ready: 0, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
        accounts: [],
      };
      if (!engines.some(e => e.engine === 'zcode')) engines.push(created);
      return {
        install: {
          installId,
          engine: 'zcode',
          displayName: 'ZCode',
          command: 'npm i -g @zhipu-ai/zcode',
          manager: 'npm',
          status: 'succeeded',
          stage: '已安装 v1.2.0 并自动启用',
          outputTail: '$ npm i -g @zhipu-ai/zcode\nadded 1 package',
          installedVersion: '1.2.0',
          selectedPath: '/usr/local/bin/zcode',
          startedAt: '2026-12-12T00:00:00Z',
          finishedAt: '2026-12-12T00:00:05Z',
        },
        engines,
      };
    },
    syncAcpRegistry: async () => {
      calls.push({ op: 'syncRegistry' });
      // Return AcpRegistryStateView directly (exact Core contract) including lastError fallback message
      return {
        syncedAt: '2026-12-11T10:00:00.000Z',
        source: 'remote',
        registryUrl: 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
        items: [{ id: 'gemini-cli', name: 'Gemini CLI', description: 'Synced from CDN', suggestedCommand: ['gemini', '--acp'], protocol: 'acp', source: 'acp-registry' }],
        lastError: 'CDN 速率受限，已保留缓存',
      };
    },
    probeCustomEngine: async input => {
      calls.push({ op: 'probeCustom', input });
      return {
        ok: true,
        binaryPath: input.command[0],
        message: '握手成功',
        handshake: {
          ok: true,
          protocol: input.protocol,
          models: [{ value: 'custom-v1', label: 'Custom V1' }, { value: 'custom-v2', label: 'Custom V2' }],
          latencyMs: 18,
          message: '握手成功',
        },
      };
    },
    createCustomEngine: async input => {
      calls.push({ op: 'createCustom', input });
      const created = {
        engine: 'custom:my-pi', kind: 'custom-pi', displayName: input.displayName, protocol: input.protocol,
        safetyTier: 'L2-host-gate', isCustom: true, enabled: true, installed: true,
        rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
        installHint: { command: '', docsUrl: '', note: '' },
        poolSummary: { total: 0, enabled: 0, ready: 0, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
        accounts: [],
      };
      engines.push(created);
      return { engine: created, engines };
    },
  };

  const host = dom.window.document.getElementById('host');
  const openedSkills = [];
  let openedProcesses = 0;
  const ctrl = new EnginesAccountsController({
    host: () => host,
    client: fakeClient,
    opener: {},
    isOnline: () => true,
    onClose: () => {},
    onMutated: () => {},
    onOpenSkills: eng => openedSkills.push(eng),
    onOpenProcesses: () => { openedProcesses++; },
    getProcessSummary: () => '无常驻 · 已休眠 4',
  });

  await ctrl.open('dsh');
  assert.ok(host.querySelector('.ea-master-detail'), 'Master-Detail 2-column layout rendered');
  assert.ok(host.querySelector('[data-ea-engine-hero="dsh"]'), 'DSH hero rendered');
  assert.ok(host.querySelector('[data-ea-env-profiles]'), 'DSH renders env-profiles section');
  assert.equal(host.querySelector('.ea-ledger-table'), null, 'env-profiles engine must not render empty 5H/7D quota table');
  assert.match(host.textContent, /L2 审批拦截/);
  assert.match(host.textContent, /deepseek-reasoner/);
  assert.match(host.textContent, /复制 dsh login/);
  assert.match(host.textContent, /无常驻 · 已休眠 4/);

  // Process governance entry merged into Agent Center rail footer
  host.querySelector('[data-ea-open-processes]').click();
  assert.equal(openedProcesses, 1);

  // Disabled installed engine (OMP) stays visible in unified Installed list with OFF switch
  const ompRow = host.querySelector('[data-ea-rail-engine="omp"]');
  assert.ok(ompRow, 'disabled installed OMP listed in unified rail');
  assert.equal(ompRow.classList.contains('is-off'), true);
  const ompSwitch = host.querySelector('[data-ea-toggle-engine="omp"]');
  assert.equal(ompSwitch.getAttribute('aria-checked'), 'false');
  ompSwitch.click();
  await new Promise(r => setTimeout(r, 10));
  assert.ok(calls.some(c => c.op === 'updateEngine' && c.eng === 'omp' && c.patch.enabled === true));

  // Uninstalled agent (ZCode) appears in collapsible rail section & opens embedded install panel
  assert.ok(host.querySelector('[data-ea-uninstalled-row="zcode"]'), 'uninstalled ZCode listed in rail');
  host.querySelector('[data-ea-uninstalled-row="zcode"] [data-ea-open-install="zcode"]').click();
  assert.ok(host.querySelector('[data-ea-install-panel="zcode"]'), 'clicking download opens embedded install panel');
  assert.match(host.textContent, /npm i -g @zhipu-ai\/zcode/);
  assert.match(host.textContent, /npm 已就绪/);
  host.querySelector('[data-ea-start-install="zcode"]').click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(calls.some(c => c.op === 'installEngine' && c.eng === 'zcode'));
  ctrl.destroy();

  host.querySelector('[data-ea-open-discovery="catalog"]').click();
  assert.ok(host.querySelector('[data-ea-discovery-tab-panel="catalog"]'));
  assert.match(host.textContent, /ZCode/);

  host.querySelector('[data-ea-discovery-tab="registry"]').click();
  assert.ok(host.querySelector('[data-ea-discovery-tab-panel="registry"]'));
  host.querySelector('[data-ea-sync-registry]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.ok(calls.some(c => c.op === 'syncRegistry'));
  assert.ok(host.querySelector('[data-ea-registry-row="gemini-cli"]'), 'syncing registry must preserve/update rows instead of clearing list');
  assert.match(host.textContent, /Synced from CDN/);
  assert.match(host.textContent, /CDN 速率受限/);

  host.querySelector('[data-ea-prefill-custom="gemini-cli"]').click();
  assert.ok(host.querySelector('[data-ea-discovery-tab-panel="custom"]'));
  assert.equal(host.querySelector('[data-ea-field="customName"]').value, 'Gemini CLI');
  assert.equal(host.querySelector('[data-ea-field="customCommand"]').value, 'gemini --acp');

  host.querySelector('[data-ea-probe-custom]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.ok(host.querySelector('[data-ea-custom-probe-result]'));
  assert.match(host.querySelector('[data-ea-custom-probe-result]').textContent, /握手成功/);
  assert.match(host.querySelector('[data-ea-custom-probe-result]').textContent, /探测到 2 个模型/);
  assert.match(host.querySelector('[data-ea-custom-probe-result]').textContent, /18ms/);

  host.querySelector('[data-ea-create-custom]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.ok(calls.some(c => c.op === 'createCustom'));
});

test('MA-04 Views 2 & 4: capability-driven composer hides unsupported Goal, and collab popover renders presets, channel & L1/L2/L3 safety tags', () => {
  const withoutGoal = composerAddControlHtml({
    scope: 'new', open: true, disabled: false, goalArmed: false, goalSupported: false,
  });
  assert.doesNotMatch(withoutGoal, /data-composer-add-goal/);
  const withGoal = composerAddControlHtml({
    scope: 'new', open: true, disabled: false, goalArmed: false, goalSupported: true,
  });
  assert.match(withGoal, /data-composer-add-goal/);

  const dshCaps = DEFAULT_AGENT_CATALOG.capabilitiesFor('dsh');
  const agents = [
    { id: 'local-dsh', name: 'DSH', engine: 'dsh', protocol: 'acp', safetyTier: 'L2-host-gate', capabilities: dshCaps },
    { id: 'local-codex', name: 'Codex', engine: 'codex', protocol: 'codex-rpc', safetyTier: 'L1-sandbox' },
    { id: 'local-custom', name: '内部ACP', engine: 'custom:corp', protocol: 'acp', safetyTier: 'L3-snapshot' },
  ];
  const presets = [
    {
      id: 'builtin-dual-sota', name: '严审双核', strategy: 'dual_review', defaultScope: 'turn',
      slots: [{ role: '逻辑复核', engine: 'codex' }, { role: '边界排查', engine: 'dsh' }],
      isBuiltin: true, sortOrder: 10, createdAt: '', updatedAt: '',
    },
  ];
  const collabHtml = collaborationComposerControlHtml({
    scope: 'session',
    policy: { enabled: true, strategy: 'dual_review', reviewers: [{ agentId: 'local-codex' }, { agentId: 'local-custom' }] },
    agents,
    parentAgentId: 'local-dsh',
    popoverOpen: true,
    presets,
  });
  assert.match(collabHtml, /data-collab-preset-pick="builtin-dual-sota"/);
  assert.match(collabHtml, /严审双核/);
  assert.match(collabHtml, /MCP 自动挂载/);
  assert.match(collabHtml, /L1 沙箱/);
  assert.match(collabHtml, /L2 审批拦截/);
  assert.match(collabHtml, /L3 快照/);
  assert.equal(protocolDisplayLabel('pi-rpc', 'omp'), 'Pi RPC');
  assert.equal(safetyTierLabel('L2-host-gate', 'dsh'), 'L2 审批拦截');
  assert.equal(collabChannelLabel({ engine: 'omp', protocol: 'pi-rpc' }), 'Host Tool');
});

test('MA-04 standalone renderEnginesAccountsView preserves full-isolated rendering for native engines', () => {
  const html = renderEnginesAccountsView({
    engines: [{
      engine: 'codex', kind: 'native', displayName: 'Codex', enabled: true, installed: true,
      selectedPath: '/opt/homebrew/bin/codex', version: '0.96.0',
      rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
      installHint: { command: 'npm i -g @openai/codex', docsUrl: 'https://openai.com', note: '' },
      poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [{
        id: 'x1', engine: 'codex', kind: 'host_default', label: '本机默认', sortOrder: 0, enabled: true, active: true,
        routeKind: 'official', secretConfigured: false, status: 'ready',
        createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
      }],
    }],
    selectedTab: 'codex',
    selectedEngine: 'codex',
    loading: false,
    scanning: false,
    refreshingAccounts: false,
    online: true,
  });
  assert.match(html, /ea-ledger-table/);
  assert.match(html, /ea-ledger-item/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /限额自动轮换/);
});

test('Agent Center UI renders update badges, inline upgrade flow, and manualOnly docs guidance without one-click install', () => {
  const upgradeHtml = renderEnginesAccountsView({
    engines: [{
      engine: 'claude-code', kind: 'native', displayName: 'Claude Code', enabled: true, installed: true,
      selectedPath: '/opt/homebrew/bin/claude', version: '2.1.332',
      rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
      installHint: { command: 'npm install -g @anthropic-ai/claude-code', docsUrl: 'https://docs.anthropic.com', note: '' },
      poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [],
      updateInfo: {
        engine: 'claude-code',
        status: 'update-available',
        installedVersion: '2.1.332',
        latestVersion: '2.1.348',
        installOrigin: 'homebrew-cask',
        originPackage: 'claude-code',
        canUpgradeInApp: true,
        upgradeCommand: 'brew upgrade --cask claude-code',
        checkedAt: '2026-12-16T09:00:00Z',
      },
    }],
    selectedTab: 'claude-code',
    selectedEngine: 'claude-code',
    loading: false,
    scanning: false,
    checkingUpdates: false,
    refreshingAccounts: false,
    online: true,
  });
  assert.match(upgradeHtml, /data-ea-check-updates/);
  assert.match(upgradeHtml, /v2\.1\.332 → v2\.1\.348/);
  assert.match(upgradeHtml, /data-ea-start-upgrade="claude-code"/);
  assert.match(upgradeHtml, /升级到 v2\.1\.348/);
  assert.match(upgradeHtml, /Homebrew Cask \(claude-code\)/);
  assert.match(upgradeHtml, /ea-rail-dot is-accent/);

  const standaloneCodexHtml = renderEnginesAccountsView({
    engines: [{
      engine: 'codex', kind: 'native', displayName: 'Codex', enabled: true, installed: true,
      selectedPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', version: '0.178.0-alpha.5',
      rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
      installHint: { command: 'npm install -g @openai/codex', docsUrl: 'https://github.com/openai/codex', note: '' },
      poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [],
      updateInfo: {
        engine: 'codex',
        status: 'update-available',
        installedVersion: '0.178.0-alpha.5',
        latestVersion: '0.178.0',
        installOrigin: 'standalone',
        canUpgradeInApp: true,
        upgradeCommand: 'codex update',
        checkedAt: '2026-12-16T10:00:00Z',
      },
    }],
    selectedTab: 'codex',
    selectedEngine: 'codex',
    loading: false,
    scanning: false,
    refreshingAccounts: false,
    online: true,
  });
  assert.match(standaloneCodexHtml, /data-ea-start-upgrade="codex"/);
  assert.match(standaloneCodexHtml, /升级到 v0\.178\.0/);
  assert.match(standaloneCodexHtml, /官方独立安装器/);
  assert.match(standaloneCodexHtml, /codex update/);

  const runningUpgradeHtml = renderEnginesAccountsView({
    engines: [{
      engine: 'claude-code', kind: 'native', displayName: 'Claude Code', enabled: true, installed: true,
      selectedPath: '/opt/homebrew/bin/claude', version: '2.1.332',
      rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
      installHint: { command: 'npm install -g @anthropic-ai/claude-code', docsUrl: 'https://docs.anthropic.com', note: '' },
      poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [],
    }],
    installsByEngine: new Map([['claude-code', {
      installId: 'upg_123456',
      engine: 'claude-code',
      displayName: 'Claude Code',
      action: 'upgrade',
      command: 'brew upgrade --cask claude-code',
      manager: 'brew',
      status: 'running',
      stage: '正在通过 brew 升级 Claude Code…',
      outputTail: '$ brew upgrade --cask claude-code',
      startedAt: '2026-12-16T09:00:00Z',
    }]]),
    selectedTab: 'claude-code',
    selectedEngine: 'claude-code',
    loading: false,
    scanning: false,
    refreshingAccounts: false,
    online: true,
  });
  assert.match(runningUpgradeHtml, /data-ea-upgrade-panel="claude-code"/);
  assert.match(runningUpgradeHtml, /data-ea-cancel-install="upg_123456"/);
  assert.match(runningUpgradeHtml, /取消升级/);

  // Completed or cancelled upgrade sessions must not leave lingering upgrade panels on screen
  for (const terminalStatus of ['succeeded', 'cancelled']) {
    const doneUpgradeHtml = renderEnginesAccountsView({
      engines: [{
        engine: 'claude-code', kind: 'native', displayName: 'Claude Code', enabled: true, installed: true,
        selectedPath: '/opt/homebrew/bin/claude', version: '2.1.345',
        rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
        installHint: { command: 'npm install -g @anthropic-ai/claude-code', docsUrl: 'https://docs.anthropic.com', note: '' },
        poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
        accounts: [],
      }],
      installsByEngine: new Map([['claude-code', {
        installId: 'upg_123456',
        engine: 'claude-code',
        displayName: 'Claude Code',
        action: 'upgrade',
        command: 'brew upgrade --cask claude-code',
        manager: 'brew',
        status: terminalStatus,
        stage: terminalStatus === 'succeeded' ? '已从 v2.1.332 升级至 v2.1.345' : '已取消升级',
        outputTail: '==> Fetching downloads for: claude-code',
        startedAt: '2026-12-16T09:00:00Z',
        finishedAt: '2026-12-16T09:01:00Z',
      }]]),
      selectedTab: 'claude-code',
      selectedEngine: 'claude-code',
      loading: false,
      scanning: false,
      refreshingAccounts: false,
      online: true,
    });
    assert.doesNotMatch(doneUpgradeHtml, /data-ea-upgrade-panel="claude-code"/, `upgrade panel must hide when status=${terminalStatus}`);
  }

  // Failed upgrade stays visible with a dismiss action so user can inspect and close the error log
  const failedUpgradeHtml = renderEnginesAccountsView({
    engines: [{
      engine: 'claude-code', kind: 'native', displayName: 'Claude Code', enabled: true, installed: true,
      selectedPath: '/opt/homebrew/bin/claude', version: '2.1.332',
      rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
      installHint: { command: 'npm install -g @anthropic-ai/claude-code', docsUrl: 'https://docs.anthropic.com', note: '' },
      poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
      accounts: [],
    }],
    installsByEngine: new Map([['claude-code', {
      installId: 'upg_fail',
      engine: 'claude-code',
      displayName: 'Claude Code',
      action: 'upgrade',
      command: 'brew upgrade --cask claude-code',
      manager: 'brew',
      status: 'failed',
      stage: '升级失败',
      error: '升级命令退出异常（exit 1）',
      outputTail: 'Error: network unreachable',
      startedAt: '2026-12-16T09:00:00Z',
      finishedAt: '2026-12-16T09:01:00Z',
    }]]),
    selectedTab: 'claude-code',
    selectedEngine: 'claude-code',
    loading: false,
    scanning: false,
    refreshingAccounts: false,
    online: true,
  });
  assert.match(failedUpgradeHtml, /data-ea-upgrade-panel="claude-code"/);
  assert.match(failedUpgradeHtml, /data-ea-dismiss-upgrade="claude-code"/);

  const manualHtml = renderEnginesAccountsView({
    engines: [],
    catalogEntries: [{
      engine: 'trae',
      displayName: 'Trae CLI',
      shortName: 'Trae',
      iconKey: 'trae',
      category: 'cn',
      protocol: 'acp',
      safetyTier: 'L2-host-gate',
      capabilities: DEFAULT_AGENT_CATALOG.capabilitiesFor('trae'),
      docsUrl: 'https://github.com/bytedance/trae-agent',
      installHint: {
        command: 'git clone https://github.com/bytedance/trae-agent.git',
        docsUrl: 'https://github.com/bytedance/trae-agent',
        note: '源码安装',
        manualOnly: true,
      },
      installPrereq: { manager: 'cli', binary: 'manual', available: false, detail: '需按文档手动安装' },
      installed: false,
      enabled: false,
    }],
    selectedTab: 'trae',
    selectedEngine: 'trae',
    loading: false,
    scanning: false,
    refreshingAccounts: false,
    online: true,
  });
  assert.match(manualHtml, /data-ea-open-docs="https:\/\/github\.com\/bytedance\/trae-agent"/);
  assert.match(manualHtml, /打开官方文档/);
  assert.doesNotMatch(manualHtml, /data-ea-start-install="trae"/);
});

test('EnginesAccountsController hides upgrade log panel on completion and allows dismissing failed upgrade log', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;

  const claudeCaps = DEFAULT_AGENT_CATALOG.capabilitiesFor('claude-code');
  let currentVersion = '2.1.332';
  let upgradeStatus = 'succeeded';
  const makeEngine = () => ({
    engine: 'claude-code', kind: 'native', displayName: 'Claude Code', shortName: 'Claude', iconKey: 'claude',
    protocol: 'claude-stream', category: 'native', safetyTier: claudeCaps.collaboration.safetyTier, capabilities: claudeCaps,
    enabled: true, installed: true, selectedPath: '/opt/homebrew/bin/claude', version: currentVersion,
    rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
    installHint: { command: 'npm install -g @anthropic-ai/claude-code', docsUrl: 'https://docs.anthropic.com', note: '' },
    poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
    accounts: [],
    updateInfo: currentVersion === '2.1.345'
      ? {
        engine: 'claude-code', status: 'up-to-date', installedVersion: '2.1.345', latestVersion: '2.1.345',
        installOrigin: 'homebrew-cask', originPackage: 'claude-code', canUpgradeInApp: true,
        upgradeCommand: 'brew upgrade --cask claude-code', checkedAt: '2026-12-16T10:01:00Z',
      }
      : {
        engine: 'claude-code', status: 'update-available', installedVersion: '2.1.332', latestVersion: '2.1.345',
        installOrigin: 'homebrew-cask', originPackage: 'claude-code', canUpgradeInApp: true,
        upgradeCommand: 'brew upgrade --cask claude-code', checkedAt: '2026-12-16T10:00:00Z',
      },
  });

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:7420',
    cockpitEngines: async () => ({ engines: [makeEngine()] }),
    cockpitCatalog: async () => ({ items: [] }),
    upgradeCockpitEngine: async () => ({
      install: {
        installId: 'upg_claude_1',
        engine: 'claude-code',
        displayName: 'Claude Code',
        action: 'upgrade',
        command: 'brew upgrade --cask claude-code',
        manager: 'brew',
        status: 'running',
        stage: '正在通过 brew 升级 Claude Code…',
        outputTail: '$ brew upgrade --cask claude-code',
        startedAt: '2026-12-16T10:00:00Z',
      },
    }),
    getCockpitInstall: async installId => {
      if (upgradeStatus === 'succeeded') {
        currentVersion = '2.1.345';
        return {
          install: {
            installId,
            engine: 'claude-code',
            displayName: 'Claude Code',
            action: 'upgrade',
            command: 'brew upgrade --cask claude-code',
            manager: 'brew',
            status: 'succeeded',
            stage: '已从 v2.1.332 升级至 v2.1.345',
            outputTail: 'Cask claude-code (2.1.345)',
            installedVersion: '2.1.345',
            startedAt: '2026-12-16T10:00:00Z',
            finishedAt: '2026-12-16T10:00:30Z',
          },
          engines: [makeEngine()],
        };
      }
      return {
        install: {
          installId,
          engine: 'claude-code',
          displayName: 'Claude Code',
          action: 'upgrade',
          command: 'brew upgrade --cask claude-code',
          manager: 'brew',
          status: 'failed',
          stage: '升级失败',
          error: 'brew 升级退出码 1',
          outputTail: 'Error: download failed',
          startedAt: '2026-12-16T10:00:00Z',
          finishedAt: '2026-12-16T10:00:30Z',
        },
      };
    },
  };

  const host = dom.window.document.getElementById('host');
  const ctrl = new EnginesAccountsController({
    host: () => host,
    client: fakeClient,
    opener: {},
    isOnline: () => true,
    onClose: () => {},
    onMutated: () => {},
  });

  await ctrl.open('claude-code');
  host.querySelector('[data-ea-start-upgrade="claude-code"]').click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(host.querySelector('[data-ea-upgrade-panel="claude-code"]'), 'upgrade panel visible while running');

  // Wait for scheduled poll (600ms) to complete with status=succeeded
  await new Promise(r => setTimeout(r, 700));
  assert.equal(host.querySelector('[data-ea-upgrade-panel="claude-code"]'), null, 'upgrade panel automatically hides after completion');
  assert.match(host.querySelector('.ea-notice')?.textContent ?? '', /已从 v2\.1\.332 升级至 v2\.1\.345/);
  assert.match(host.querySelector('.ea-hero-ver')?.textContent ?? '', /v2\.1\.345/);

  // Failed upgrade stays visible until user clicks dismiss
  currentVersion = '2.1.332';
  upgradeStatus = 'failed';
  await ctrl.open('claude-code');
  host.querySelector('[data-ea-start-upgrade="claude-code"]').click();
  await new Promise(r => setTimeout(r, 700));
  assert.ok(host.querySelector('[data-ea-upgrade-panel="claude-code"]'), 'failed upgrade panel remains visible');
  host.querySelector('[data-ea-dismiss-upgrade="claude-code"]').click();
  assert.equal(host.querySelector('[data-ea-upgrade-panel="claude-code"]'), null, 'clicking dismiss hides failed upgrade panel');

  ctrl.destroy();
});

test('App-bundle engine with update-available shows update-guide button in hero, expands drawer with standalone install option, and reports accurate check-updates notice', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;

  const codexCaps = DEFAULT_AGENT_CATALOG.capabilitiesFor('codex');
  const codexEngine = {
    engine: 'codex', kind: 'native', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex',
    protocol: 'codex-rpc', category: 'native', safetyTier: codexCaps.collaboration.safetyTier, capabilities: codexCaps,
    enabled: true, installed: true,
    selectedPath: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    version: '0.178.0-alpha.5',
    rotationEnabled: false, rotationStrategy: 'priority', candidates: [],
    installHint: { command: 'npm install -g @openai/codex', docsUrl: 'https://github.com/openai/codex', note: '' },
    poolSummary: { total: 1, enabled: 1, ready: 1, cooling: 0, authExpired: 0, unauthenticated: 0, rotationEnabled: false, rotationStrategy: 'priority' },
    accounts: [],
    updateInfo: {
      engine: 'codex',
      status: 'update-available',
      installedVersion: '0.178.0-alpha.5',
      latestVersion: '0.178.0',
      installOrigin: 'app-bundle',
      canUpgradeInApp: false,
      reason: '当前 CLI 来自桌面应用 ChatGPT.app 内置二进制，请在对应桌面应用内更新',
      checkedAt: '2026-12-16T10:00:00Z',
    },
  };

  const fakeClient = {
    baseUrl: 'http://127.0.0.1:7420',
    cockpitEngines: async () => ({ engines: [codexEngine] }),
    cockpitCatalog: async () => ({
      items: [{
        engine: 'codex', displayName: 'Codex', shortName: 'Codex', iconKey: 'codex', category: 'native', protocol: 'codex-rpc',
        safetyTier: codexCaps.collaboration.safetyTier, capabilities: codexCaps,
        installHint: codexEngine.installHint,
        installPrereq: { manager: 'npm', binary: 'npm', available: true, detail: 'npm 已就绪' },
        installed: true, enabled: true,
      }],
    }),
    checkCockpitEngineUpdates: async () => ({
      updates: [codexEngine.updateInfo],
      engines: [codexEngine],
    }),
  };

  const host = dom.window.document.getElementById('host');
  const ctrl = new EnginesAccountsController({
    host: () => host,
    client: fakeClient,
    opener: {},
    isOnline: () => true,
    onClose: () => {},
    onMutated: () => {},
  });

  await ctrl.open('codex');
  // Hero has an explicit update-guide button instead of leaving the new version badge without any button
  const guideBtn = host.querySelector('[data-ea-show-update-guide="codex"]');
  assert.ok(guideBtn, 'hero must render update-guide button when update-available but cannot upgrade in-app');
  assert.match(guideBtn.textContent ?? '', /更新方式/);
  assert.equal(host.querySelector('.ea-cli-drawer')?.hasAttribute('open'), false);

  // Clicking the hero button opens the drawer, highlights the update row, and surfaces both ChatGPT.app source & standalone install action
  guideBtn.click();
  assert.equal(host.querySelector('.ea-cli-drawer')?.hasAttribute('open'), true, 'clicking 更新方式 expands CLI drawer');
  const updateRow = host.querySelector('[data-ea-update-row="codex"]');
  assert.ok(updateRow?.classList.contains('is-highlighted'), 'update row is highlighted');
  assert.match(updateRow?.textContent ?? '', /桌面应用内置 \(ChatGPT\.app\)/);
  assert.ok(updateRow?.querySelector('[data-ea-start-install="codex"]'), 'standalone install button offered for app-bundle Codex');
  assert.match(updateRow?.querySelector('[data-ea-start-install="codex"]')?.textContent ?? '', /安装独立版 v0\.178\.0/);
  assert.ok(updateRow?.querySelector('[data-ea-copy-cmd="npm install -g @openai/codex"]'), 'copy install command button offered');

  // Manual check-updates notice honestly says 查看更新方式 instead of 一键升级 when none are in-app upgradable
  host.querySelector('[data-ea-check-updates]').click();
  await new Promise(r => setTimeout(r, 20));
  const noticeText = host.querySelector('.ea-notice')?.textContent ?? '';
  assert.match(noticeText, /查看更新方式/);
  assert.doesNotMatch(noticeText, /一键升级/);

  ctrl.destroy();
});
