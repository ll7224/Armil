/** HTTP contracts shared by the account-management router and OpenAPI. */
import { z } from 'zod/v4';
import { ENGINE_ID_PATTERN } from './engines/index.js';

const str = z.string();
const flag = z.boolean();
const strings = z.array(str);
const dict = z.record(str, str);
const engine = z.string().regex(ENGINE_ID_PATTERN);
const strategy = z.enum(['priority', 'quota']);
const authMode = z.enum(['bearer', 'x-api-key', 'x-goog-api-key']);
const kind = z.enum(['host_default', 'oauth', 'relay', 'api_key', 'env_profile']);
const status = z.enum(['ready', 'cooling', 'auth_expired', 'unauthenticated']);
const protocol = z.enum(['claude-stream', 'codex-rpc', 'acp', 'pi-rpc']);
const safetyTier = z.enum(['L1-sandbox', 'L2-host-gate', 'L3-snapshot']);
const config = z.object({ defaultModel: str, models: strings, modelProvider: str, headers: dict, extraEnv: dict }).partial();
const quota = z.object({ windows: z.array(z.object({ label: str, usedPercent: z.number(), windowMinutes: z.number().optional(), resetsAt: str.optional() })), creditsSummary: str.optional(), ordinaryUsageAllowed: flag.optional(), spendControlReached: flag.optional() });
const usageBucket = z.object({ tokens: z.number(), inputTokens: z.number(), outputTokens: z.number(), cacheReadTokens: z.number(), cacheWriteTokens: z.number(), costUsd: z.number().nullable(), unpricedTokens: z.number().optional(), unmeterableCalls: z.number().optional() });
export const usageSummary = z.object({ window5h: usageBucket, window7d: usageBucket, total: usageBucket, cacheHitRate: z.number().optional(), activeSessions: z.number() });
export const poolSummary = z.object({ total: z.number(), enabled: z.number(), ready: z.number(), cooling: z.number(), authExpired: z.number(), unauthenticated: z.number(), rotationEnabled: flag, rotationStrategy: strategy, rotationPreemptPercent: z.number().optional() });
export const accountPreview = z.object({ id: str, label: str, kind, enabled: flag, active: flag, status, routeKind: str, routeLabel: str.optional(), accountLabel: str.optional(), cooldownUntil: str.optional(), quota: quota.optional() });
export const engineCapabilities = z.object({
  streaming: flag,
  interrupt: flag,
  midTurnInput: z.enum(['native-steer', 'interrupt-redirect', 'queue-only']),
  nativeResume: z.enum(['native', 'none']),
  images: z.enum(['native', 'path-fallback']),
  modelSwitch: z.enum(['live', 'next-turn', 'startup-only', 'none']),
  allowCustomModel: flag,
  effort: flag,
  serviceTier: flag,
  permissionModes: strings,
  hostApproval: z.enum(['native', 'acp-host', 'pi-host', 'none']),
  accountPool: z.enum(['full-isolated', 'env-profiles', 'host-only']),
  goalMode: z.enum(['native', 'marker-loop', 'none']),
  terminalHandoff: z.enum(['native-resume', 'open-cwd', 'none']),
  collaboration: z.object({
    asParent: z.enum(['mcp', 'cli', 'host-tool', 'both', 'none']),
    asChild: flag,
    safetyTier,
  }),
});
export const engineModelPrefs = z.object({
  defaultModel: str.optional(),
  customModels: strings.optional(),
  hiddenModels: strings.optional(),
  modelOrder: strings.optional(),
});
const account = accountPreview.omit({ active: true }).extend({ active: flag.optional(), engine, config: config.optional(), sortOrder: z.number(), secretConfigured: flag, baseUrl: str.optional(), authMode: authMode.optional(), accountKey: str.optional(), cooldownReason: str.optional(), lastError: str.optional(), lastUsedAt: str.optional(), createdAt: str, updatedAt: str, probedAt: str.optional(), modelCount: z.number().optional(), refreshing: flag.optional(), quotaState: str.optional(), quotaError: str.optional(), usageSummary: usageSummary.optional() });
const versionProbe = z.enum(['ok', 'timeout', 'failed', 'unparseable', 'skipped']);
const candidate = z.object({ path: str, realPath: str, source: str, version: str.optional(), versionProbe: versionProbe.optional(), wrapper: str.optional() });
const hint = z.object({
  command: str,
  docsUrl: str,
  note: str,
  manualOnly: flag.optional(),
  upgradeCommand: str.optional(),
});
const updateInfo = z.object({
  engine,
  status: z.enum(['up-to-date', 'update-available', 'unsupported', 'error']),
  installedVersion: str.optional(),
  latestVersion: str.optional(),
  installOrigin: z.enum(['npm', 'pnpm', 'bun', 'homebrew-formula', 'homebrew-cask', 'uv', 'standalone', 'app-bundle', 'script', 'custom', 'unknown']),
  originPackage: str.optional(),
  canUpgradeInApp: flag,
  upgradeCommand: str.optional(),
  reason: str.optional(),
  checkedAt: str,
});
const installSession = z.object({
  installId: str,
  engine,
  displayName: str,
  action: z.enum(['install', 'upgrade']).optional(),
  command: str,
  manager: z.enum(['npm', 'brew', 'uv', 'sh', 'cli']),
  status: z.enum(['running', 'verifying', 'succeeded', 'failed', 'cancelled']),
  stage: str,
  outputTail: str,
  exitCode: z.number().optional(),
  error: str.optional(),
  previousVersion: str.optional(),
  targetVersion: str.optional(),
  installedVersion: str.optional(),
  selectedPath: str.optional(),
  retiredSessions: z.number().optional(),
  authHint: z.object({ command: str.optional(), note: str }).optional(),
  startedAt: str,
  finishedAt: str.optional(),
});
const scan = z.object({ engine, installed: flag, candidates: z.array(candidate), selectedPath: str.optional(), suggestedCommand: strings.optional(), version: str.optional(), versionProbe: versionProbe.optional(), hostAuthDetected: str, installHint: hint, scannedAt: str });
const full = z.object({
  engine, kind: str, protocol, displayName: str, shortName: str, iconKey: str, category: str, sortOrder: z.number(), safetyTier, capabilities: engineCapabilities,
  modelPrefs: engineModelPrefs.optional(),
  enabled: flag, installed: flag, version: str.optional(), versionProbe: versionProbe.optional(), selectedPath: str.optional(), customCommand: strings.optional(), customEnv: dict.optional(), activeAccountId: str.optional(), rotationEnabled: flag, rotationStrategy: strategy, rotationPreemptPercent: z.number().optional(), tosAcknowledgedAt: str.optional(), lastScannedAt: str.optional(), candidates: z.array(candidate), installHint: hint, poolSummary, failoverOrder: strings.optional(), accounts: z.array(account), status: z.object({ routeKind: str, routeLabel: str, quotaState: str, quota: quota.optional(), quotaError: str.optional(), modelCount: z.number() }).optional(), updateInfo: updateInfo.optional(), activeInstall: installSession.optional(),
});
const catalogItem = z.object({
  engine,
  source: str,
  protocol,
  displayName: str,
  shortName: str,
  vendor: str,
  category: str,
  iconKey: str,
  docsUrl: str,
  installHint: hint,
  authHint: z.object({ command: str.optional(), note: str }).optional(),
  registered: flag,
  enabled: flag,
  installed: flag,
  selectedPath: str.optional(),
  suggestedCommand: strings.optional(),
  hostAuthDetected: str,
  safetyTier,
  capabilities: engineCapabilities,
});
export const sessionAccount = z.object({ id: str, label: str, accountLabel: str.optional(), routeLabel: str.optional(), pinned: flag.optional() });
export const rotationNotice = z.object({ fromAccount: str.optional(), toAccount: str.optional(), targetAccountId: str.optional(), reason: str, hadSideEffects: flag });
const login = z.object({ login: z.object({ loginId: str, accountId: str, isNewAccount: flag, engine, status: z.enum(['pending', 'waiting_browser', 'succeeded', 'failed', 'cancelled']), authUrl: str.optional(), ptySupported: flag, outputTail: str, error: str.optional(), account: account.optional(), startedAt: str, finishedAt: str.optional() }) });
const cmd = z.object({ customCommand: strings.nullable(), customEnv: dict.nullable(), handshakeProbe: flag }).partial();
const probe = z.object({ ok: flag, message: str, binaryPath: str.optional(), version: str.optional(), handshake: z.record(str, z.unknown()).optional() });
const seqField = z.number().int().nonnegative().optional();
const accounts = z.object({ account, engine: full, asOfSeq: seqField });
const engines = z.object({ engines: z.array(full), asOfSeq: seqField, updatesCheckedAt: str.optional() });
const one = z.object({ engine: full, asOfSeq: seqField });
const registryItem = z.object({
  id: str,
  name: str,
  description: str,
  vendor: str.optional(),
  version: str.optional(),
  homepage: str.optional(),
  installCommand: str.optional(),
  suggestedCommand: strings.optional(),
  protocol: z.literal('acp'),
  source: z.literal('acp-registry'),
});
const registryState = z.object({
  syncedAt: str,
  source: z.enum(['remote', 'cache', 'fallback']),
  registryUrl: str,
  items: z.array(registryItem),
  lastError: str.optional(),
});
const collabPresetSlot = z.object({
  role: str,
  agentId: str.optional(),
  engine,
  model: str.optional(),
  effort: str.optional(),
  mode: z.enum(['readonly', 'write']).optional(),
});
const collabPreset = z.object({
  defaultScope: z.enum(['turn', 'session']).optional(),
  id: str,
  name: str,
  description: str.optional(),
  primaryEngine: engine.optional(),
  strategy: z.enum(['auto', 'verify', 'dual_review']),
  slots: z.array(collabPresetSlot),
  isBuiltin: flag,
  sortOrder: z.number(),
  createdAt: str,
  updatedAt: str,
});
const collabPresetInput = z.object({
  defaultScope: z.enum(['turn', 'session']).optional(),
  id: str.optional(),
  name: str,
  description: str.optional(),
  primaryEngine: engine.optional(),
  strategy: z.enum(['auto', 'verify', 'dual_review']).optional(),
  slots: z.array(collabPresetSlot),
  sortOrder: z.number().optional(),
});
const keyFields = { apiKey: str, authMode, baseUrl: str, config, secretHeaders: dict };
const prefix = '/api/v1/cockpit';
const operations: [string, string, string, z.ZodType | null, z.ZodType, number?][] = [
  ['get', '/catalog', '极速列出全部可发现的主流与自定义 Agent 目录（Tier 1 零子进程探测 + ACP Registry 缓存）', null, z.object({ items: z.array(catalogItem), scannedAt: str, registry: registryState.optional(), asOfSeq: seqField })],
  ['post', '/catalog/registry/sync', '手动触发只读同步官方 ACP Registry 缓存', null, registryState],
  ['get', '/collaboration-presets', '列出协作分工预设列表', null, z.object({ presets: z.array(collabPreset) })],
  ['post', '/collaboration-presets', '创建用户自定义协作分工预设', collabPresetInput, z.object({ preset: collabPreset, presets: z.array(collabPreset) }), 201],
  ['patch', '/collaboration-presets/{id}', '更新协作分工预设', collabPresetInput.partial(), z.object({ preset: collabPreset, presets: z.array(collabPreset) })],
  ['delete', '/collaboration-presets/{id}', '删除用户自定义协作分工预设', null, z.object({ deleted: flag, id: str, presets: z.array(collabPreset) })],
  ['get', '/engines', '列出本机已登记引擎、能力元数据与账号池', null, engines],
  ['post', '/engines/scan', '扫描本机 CLI（Tier 2 版本与宿主鉴权懒探测）', z.object({ engines: z.array(engine).optional() }), engines.extend({ scan: z.array(scan) })],
  ['post', '/engines/check-updates', '只读检查已安装 CLI 的远端最新版本与升级通道（零写库、零广播事件）', z.object({ engines: z.array(engine).optional(), force: flag.optional() }), engines.extend({ updates: z.array(updateInfo), checkedAt: str.optional() })],
  ['post', '/engines/{engine}/install', '发起受控白名单内置 Agent CLI 应用内安装', z.object({}), z.object({ install: installSession }), 202],
  ['post', '/engines/{engine}/upgrade', '发起受控白名单已安装 Agent CLI 应用内升级并自动回收旧版常驻进程', z.object({}), z.object({ install: installSession }), 202],
  ['get', '/installs/{installId}', '轮询应用内 CLI 安装或升级会话进度', null, z.object({ install: installSession, engines: z.array(full).optional(), asOfSeq: seqField })],
  ['post', '/installs/{installId}/cancel', '取消进行中的 CLI 安装或升级会话', z.object({}), z.object({ install: installSession })],
  ['put', '/engines/order', '调整已登记引擎的全局展示顺序', z.object({ engineIds: z.array(engine) }), engines],
  ['post', '/engines/custom', '注册自定义 ACP 或 Pi-RPC 引擎', z.object({ engine: engine.optional(), displayName: str, protocol: z.enum(['acp', 'pi-rpc']), command: strings, env: dict.optional(), enabled: flag.optional(), iconKey: str.optional(), shortName: str.optional() }), engines.extend({ engine: full }), 201],
  ['post', '/engines/probe-custom', '自定义引擎保存前现场校验可执行文件或执行 ACP 握手测试', z.object({ protocol: z.enum(['acp', 'pi-rpc']).optional(), command: strings, env: dict.optional(), handshakeProbe: flag.optional() }), probe],
  ['patch', '/engines/{engine}', '更新引擎配置（对内置 Preset 首次启用时自动登记）', cmd.extend({ enabled: flag, displayName: str, rotationEnabled: flag, rotationStrategy: strategy, rotationPreemptPercent: z.number().nullable(), acknowledgeTos: flag }).partial(), engines.extend({ engine: full })],
  ['delete', '/engines/{engine}', '删除用户自定义引擎（内置引擎不可删除）', null, engines.extend({ deleted: flag, engine })],
  ['patch', '/engines/{engine}/model-prefs', '更新单引擎模型偏好（默认模型/隐藏/排序/自定义模型）', engineModelPrefs.nullable(), engines.extend({ engine: full })],
  ['post', '/engines/{engine}/test', '测试 CLI 命令与协议握手', cmd, probe],
  ['post', '/engines/{engine}/accounts', '添加或测试 API / 中转 / 环境变量 Profile 通道', z.object({ ...keyFields, headers: dict, routeLabel: str, label: str, dryRun: flag }).partial().extend({ kind: z.enum(['api_key', 'relay', 'env_profile']) }), z.union([accounts, probe])],
  ['post', '/engines/{engine}/accounts/login/start', '开始隔离登录', z.object({ accountId: str, label: str, claudeMode: z.enum(['claudeai', 'console']), sso: flag, email: str }).partial(), login],
  ['get', '/login/{loginId}', '读取登录进度', null, login],
  ['post', '/login/{loginId}/input', '向终端输入一行', z.object({ text: str }), login],
  ['post', '/login/{loginId}/cancel', '取消登录', null, login],
  ['patch', '/accounts/{accountId}', '更新账号', z.object({ label: str, enabled: flag, apiKey: str.nullable(), authMode: authMode.nullable(), baseUrl: str.nullable(), config: config.nullable(), secretHeaders: dict.nullable(), clearCooldown: flag, recover: flag }).partial(), accounts],
  ['delete', '/accounts/{accountId}', '删除未被使用的托管账号', null, one.extend({ deleted: flag, nextActiveAccountId: str.optional() })],
  ['put', '/engines/{engine}/accounts/order', '调整账号顺序', z.object({ accountIds: strings }), one],
  ['post', '/engines/{engine}/accounts/{accountId}/activate', '设置当前账号', null, accounts.extend({ retiredSessions: z.number() })],
  ['post', '/engines/{engine}/accounts/refresh', '串行刷新账号额度', z.object({ accountId: str.optional(), force: flag.optional() }), one],
  ['post', '/sessions/{stageId}/switch-account', '在原会话切换账号', z.object({ accountId: str, pinToSession: flag.optional() }), z.object({ switched: flag, stageId: str, workItemId: str, account: sessionAccount, retiredActive: flag })],
  ['post', '/sessions/{stageId}/confirm-rotation', '核对副作用后继续当前轮次', z.object({ attempt: z.number().int().positive() }), z.object({ queued: flag }), 202],
];

export function accountApiPaths(errors: Record<string, unknown>) {
  const paths: Record<string, Record<string, unknown>> = {};
  const json = (s: z.ZodType) => { const { $schema, ...schema } = z.toJSONSchema(s); return { content: { 'application/json': { schema } } }; };
  for (const [method, path, summary, input, output, code = 200] of operations) {
    (paths[prefix + path] ??= {})[method] = {
      summary,
      parameters: Array.from(path.matchAll(/\{(\w+)\}/g), ([, name]) => ({
        name,
        in: 'path',
        required: true,
        schema: name === 'engine' ? { type: 'string', pattern: ENGINE_ID_PATTERN.source } : { type: 'string' },
      })),
      ...(input ? { requestBody: { required: !input.safeParse({}).success, ...json(input) } } : {}),
      responses: { ...errors, [code]: { description: summary, ...json(output) }, 409: { description: '当前状态不允许此操作' } },
    };
  }
  return paths;
}
