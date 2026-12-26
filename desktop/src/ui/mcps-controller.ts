/**
 * 驾驶舱全 Agent MCP 管理控制器（独立生命周期，挂载在 [data-mcps-pane-host]）。
 *
 * 设计约束：
 * 1. 仅操作 [data-mcps-pane-host]，与 SkillsController 的 [data-skills-pane-host] 物理隔离，互不覆盖草稿与 IME；
 * 2. 请求序号防竞态、编辑期后台刷新保护草稿、409 冲突允许原位刷新指纹；
 * 3. 非本机管理员设备绝不发起 /api/v1/cockpit/mcps 网络请求，旧核心 404 优雅降级提示；
 * 4. 严禁 window.confirm / alert / prompt，删除走界面内二次确认。
 */
import type { CoreClient } from '../api.js';
import type {
  CockpitMcpUpsertInput,
  DiscoveredMcpServer,
  McpRedactedEntry,
  McpSecretFieldMutation,
  McpTransportKind,
} from '../cockpit.js';
import type { NativeOpener } from '../native-open.js';
import {
  draftNeedsRetargetConfirm,
  extractEnvRefNamesForUi,
  formatMergeConflictLabel,
  normalizeUrlIdentityForUi,
  renderMcpsWorkspaceHtml,
  type McpEditorDraft,
  type McpSecretRowDraft,
  type McpsEngineScope,
  type McpsStatusFilter,
  type McpsViewState,
} from './mcps.js';

export interface McpsControllerHost {
  readonly root: HTMLElement;
  readonly client: CoreClient;
  readonly opener: NativeOpener;
  readonly signal: AbortSignal;
  readonly refreshIcon: string;
  isOnline(): boolean;
  isActiveView(): boolean;
  isRemoteDevice(): boolean;
  defaultProjectId(): string | undefined;
  onStateChanged(): void;
}

function parentDirOf(filePath: string): string {
  const normalized = filePath.replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx > 0 ? normalized.slice(0, idx) : '/';
}

function serverTargetIdentity(srv: DiscoveredMcpServer): string {
  if (srv.transport === 'stdio') {
    return JSON.stringify([
      'stdio',
      (srv.command ?? '').trim(),
      srv.args ?? [],
      (srv.cwd ?? '').trim(),
    ]);
  }
  return JSON.stringify([srv.transport, normalizeUrlIdentityForUi(srv.url ?? '')]);
}

export class McpsController {
  readonly state: McpsViewState = {
    tab: 'all',
    engineScope: 'active',
    query: '',
    filter: 'all',
    loading: false,
    refreshing: false,
    saving: false,
    error: '',
    conflictPending: false,
    notice: '',
    unsupportedCore: false,
    remoteBlocked: false,
  };
  private requestSeq = 0;
  private kvSeq = 0;
  private renderKey = '';
  private composing = false;
  private pendingRender = false;

  constructor(private readonly host: McpsControllerHost) {}

  open(): void {
    this.state.remoteBlocked = this.host.isRemoteDevice();
    if (!this.state.projectId && this.host.defaultProjectId()) {
      this.state.projectId = this.host.defaultProjectId();
    }
    this.state.notice = '';
    this.renderKey = '';
    this.render(true);
    if (this.state.remoteBlocked) return;
    if (!this.state.snapshot) {
      void this.loadSnapshot(false);
    }
  }

  setTab(tab: string): void {
    this.state.tab = tab;
    this.state.notice = '';
    this.state.error = '';
    this.state.confirmDeleteId = undefined;
    this.state.conflictPending = false;
    this.state.editor = undefined;
    this.reconcileSelection();
    this.render();
  }

  /** 按当前 Agent tab 严格校正选中项，避免删除或跨 Agent 启停后详情跳到其他 Agent */
  private reconcileSelection(): void {
    const snap = this.state.snapshot;
    if (!snap) return;
    if (this.state.tab === 'all') {
      if (!this.state.selectedServerId || !snap.servers.some(s => s.id === this.state.selectedServerId)) {
        this.state.selectedServerId = snap.servers[0]?.id;
      }
      return;
    }
    const current = snap.servers.find(s => s.id === this.state.selectedServerId);
    if (!current || current.engine !== this.state.tab) {
      this.state.selectedServerId = snap.servers.find(s => s.engine === this.state.tab)?.id;
    }
  }

  setEngineScope(scope: McpsEngineScope): void {
    this.state.engineScope = scope;
    if (scope === 'active' && this.state.tab !== 'all') {
      const stillVisible = this.state.snapshot?.engines.some(e => e.engine === this.state.tab && (e.enabled || e.counts.total > 0));
      if (!stillVisible) this.state.tab = 'all';
    }
    this.reconcileSelection();
    this.render();
  }

  setQuery(query: string): void {
    this.state.query = query;
    this.render();
  }

  setFilter(filter: McpsStatusFilter): void {
    this.state.filter = filter;
    this.render();
  }

  setProject(projectId: string): void {
    this.state.projectId = projectId;
    this.state.confirmDeleteId = undefined;
    void this.loadSnapshot(false);
  }

  selectServer(serverId: string): void {
    this.state.selectedServerId = serverId;
    this.state.editor = undefined;
    this.state.confirmDeleteId = undefined;
    this.state.conflictPending = false;
    this.state.error = '';
    this.render();
  }

  openCreateEditor(): void {
    const snap = this.state.snapshot;
    if (!snap) return;
    let target;
    if (this.state.tab !== 'all') {
      const currentEngine = snap.engines.find(e => e.engine === this.state.tab);
      if (!currentEngine?.userConfigWritable) {
        this.state.error = `${currentEngine?.displayName ?? this.state.tab} 当前仅支持只读盘点或不支持原生写入`;
        this.render();
        return;
      }
      target = currentEngine;
    } else {
      target = snap.engines.find(e => e.userConfigWritable);
    }
    if (!target) {
      this.state.error = '当前没有可写入用户级 MCP 配置的 Agent';
      this.render();
      return;
    }
    this.state.editor = {
      mode: 'create',
      engine: target.engine,
      originalCommand: '',
      originalArgsSnapshot: [],
      originalCwd: '',
      originalUrl: '',
      originalArgEnvRefs: [],
      originalUrlEnvRefs: [],
      originalEnvKeys: [],
      originalHeaderKeys: [],
      hasExistingCredentials: false,
      hasEnvHeaders: false,
      hasNativeAuth: false,
      expectedFingerprint: target.userConfigFingerprint,
      name: '',
      transport: target.supportedTransports[0] ?? 'stdio',
      transportDirty: false,
      enabled: true,
      command: '',
      commandDirty: false,
      argsText: '',
      argsDirty: false,
      hasArgSecrets: false,
      hasArgCredentialRefs: false,
      keepMaskedArgs: false,
      cwd: '',
      cwdDirty: false,
      url: '',
      urlDirty: false,
      hasUrlSecrets: false,
      hasUrlCredentialRefs: false,
      keepMaskedUrl: false,
      bearerTokenEnvVar: '',
      bearerDirty: false,
      envRows: [],
      headerRows: [],
      externalTargetChanged: false,
      forceRetargetConfirm: false,
      confirmCredentialRetarget: false,
      mergeConflictKeys: [],
      confirmMergeConflicts: false,
    };
    this.state.confirmDeleteId = undefined;
    this.state.conflictPending = false;
    this.state.error = '';
    this.state.notice = '';
    this.render(true);
  }

  openEditEditor(serverId: string): void {
    const srv = this.state.snapshot?.servers.find(s => s.id === serverId);
    if (!srv || !srv.writable) return;
    this.state.selectedServerId = srv.id;
    this.state.editor = {
      mode: 'edit',
      engine: srv.engine,
      originalServerId: srv.id,
      originalConfigPath: srv.configPath,
      originalResolvedConfigPath: srv.resolvedConfigPath,
      originalName: srv.name,
      originalIdentity: serverTargetIdentity(srv),
      originalTargetFingerprint: srv.targetFingerprint,
      originalUrlIdentity: srv.url ? normalizeUrlIdentityForUi(srv.url) : '',
      originalTransport: srv.transport,
      originalCommand: srv.command ?? '',
      originalArgsSnapshot: [...(srv.args ?? [])],
      originalCwd: srv.cwd ?? '',
      originalUrl: srv.url ?? '',
      originalBearerTokenEnvVar: srv.bearerTokenEnvVar,
      originalArgEnvRefs: extractEnvRefNamesForUi(srv.args ?? []),
      originalUrlEnvRefs: srv.urlEnvRefs?.length ? [...srv.urlEnvRefs] : extractEnvRefNamesForUi(srv.url ? [srv.url] : []),
      originalEnvKeys: srv.env.map(item => item.key),
      originalHeaderKeys: srv.headers.map(item => item.key),
      hasExistingCredentials: Boolean(
        srv.env.length
        || srv.headers.length
        || srv.envHeaders?.length
        || srv.hasArgSecrets
        || srv.hasArgCredentialRefs
        || srv.hasUrlSecrets
        || srv.hasUrlCredentialRefs
        || srv.bearerTokenEnvVar
        || srv.hasNativeAuth,
      ),
      hasEnvHeaders: Boolean(srv.envHeaders?.length),
      hasNativeAuth: Boolean(srv.hasNativeAuth),
      expectedFingerprint: srv.configFingerprint,
      name: srv.name,
      transport: srv.transport,
      transportDirty: false,
      enabled: srv.enabled,
      command: srv.command ?? '',
      commandDirty: false,
      argsText: (srv.args ?? []).join('\n'),
      argsDirty: false,
      hasArgSecrets: Boolean(srv.hasArgSecrets),
      hasArgCredentialRefs: Boolean(srv.hasArgCredentialRefs),
      keepMaskedArgs: Boolean(srv.hasArgSecrets),
      cwd: srv.cwd ?? '',
      cwdDirty: false,
      url: srv.url ?? '',
      urlDirty: false,
      hasUrlSecrets: Boolean(srv.hasUrlSecrets),
      hasUrlCredentialRefs: Boolean(srv.hasUrlCredentialRefs),
      keepMaskedUrl: Boolean(srv.hasUrlSecrets),
      bearerTokenEnvVar: srv.bearerTokenEnvVar ?? '',
      bearerDirty: false,
      envRows: srv.env.map(item => ({
        id: `kv_${++this.kvSeq}`,
        key: item.key,
        existing: true,
        isEnvRef: item.isEnvRef,
        preview: item.preview,
        action: 'keep',
        value: '',
      })),
      headerRows: srv.headers.map(item => ({
        id: `kv_${++this.kvSeq}`,
        key: item.key,
        existing: true,
        isEnvRef: item.isEnvRef,
        preview: item.preview,
        action: 'keep',
        value: '',
      })),
      externalTargetChanged: false,
      forceRetargetConfirm: false,
      confirmCredentialRetarget: false,
      mergeConflictKeys: [],
      confirmMergeConflicts: false,
    };
    this.state.confirmDeleteId = undefined;
    this.state.conflictPending = false;
    this.state.error = '';
    this.state.notice = '';
    this.render(true);
  }

  cancelEditor(): void {
    this.state.editor = undefined;
    this.state.conflictPending = false;
    this.state.error = '';
    this.render(true);
  }

  /** 同步清除改向确认复选框 DOM 状态，避免目标二次变更后 DOM 仍残留 checked=true */
  private syncRetargetConfirmAfterTargetEdit(beforeNeeds: boolean, wasConfirmed: boolean): void {
    const draft = this.state.editor;
    if (!draft) return;
    const afterNeeds = draftNeedsRetargetConfirm(draft);
    if (afterNeeds !== beforeNeeds) {
      this.render();
      return;
    }
    if (wasConfirmed && !draft.confirmCredentialRetarget) {
      const host = this.host.root.querySelector<HTMLElement>('[data-mcps-pane-host]');
      const cb = host?.querySelector<HTMLInputElement>('[data-mcp-field="confirmCredentialRetarget"]');
      if (cb) cb.checked = false;
      this.renderKey = this.currentRenderKey();
    }
  }

  updateEditorField(field: string, value: string | boolean): void {
    const draft = this.state.editor;
    if (!draft) return;
    if (field === 'engine' && typeof value === 'string' && draft.mode === 'create') {
      const target = this.state.snapshot?.engines.find(e => e.engine === value);
      if (target) {
        draft.engine = target.engine;
        draft.expectedFingerprint = target.userConfigFingerprint;
        if (!target.supportedTransports.includes(draft.transport)) {
          draft.transport = target.supportedTransports[0] ?? 'stdio';
        }
        if (target.supportsCwd === false) draft.cwd = '';
        this.render(true);
      }
      return;
    }
    if (field === 'name' && typeof value === 'string') draft.name = value;
    else if (field === 'command' && typeof value === 'string') {
      const before = draftNeedsRetargetConfirm(draft);
      const wasConfirmed = draft.confirmCredentialRetarget;
      draft.command = value;
      draft.commandDirty = true;
      draft.confirmCredentialRetarget = false;
      this.syncRetargetConfirmAfterTargetEdit(before, wasConfirmed);
      return;
    }
    else if (field === 'argsText' && typeof value === 'string') {
      const before = draftNeedsRetargetConfirm(draft);
      const wasConfirmed = draft.confirmCredentialRetarget;
      draft.argsText = value;
      draft.argsDirty = true;
      draft.confirmCredentialRetarget = false;
      this.syncRetargetConfirmAfterTargetEdit(before, wasConfirmed);
      return;
    }
    else if (field === 'cwd' && typeof value === 'string') {
      const before = draftNeedsRetargetConfirm(draft);
      const wasConfirmed = draft.confirmCredentialRetarget;
      draft.cwd = value;
      draft.cwdDirty = true;
      draft.confirmCredentialRetarget = false;
      this.syncRetargetConfirmAfterTargetEdit(before, wasConfirmed);
      return;
    }
    else if (field === 'url' && typeof value === 'string') {
      const before = draftNeedsRetargetConfirm(draft);
      const wasConfirmed = draft.confirmCredentialRetarget;
      draft.url = value;
      draft.urlDirty = true;
      draft.confirmCredentialRetarget = false;
      this.syncRetargetConfirmAfterTargetEdit(before, wasConfirmed);
      return;
    }
    else if (field === 'bearerTokenEnvVar' && typeof value === 'string') {
      const before = draftNeedsRetargetConfirm(draft);
      const wasConfirmed = draft.confirmCredentialRetarget;
      draft.bearerTokenEnvVar = value;
      draft.bearerDirty = true;
      draft.confirmCredentialRetarget = false;
      this.syncRetargetConfirmAfterTargetEdit(before, wasConfirmed);
      return;
    }
    else if (field === 'keepMaskedArgs' && typeof value === 'boolean') {
      draft.keepMaskedArgs = value;
      // 取消保留敏感原参数时清空脱敏预览，防止占位符被误提交覆盖真实凭据
      if (!value) {
        draft.argsText = '';
        draft.argsDirty = true;
      }
      draft.confirmCredentialRetarget = false;
      this.render(true);
      return;
    }
    else if (field === 'keepMaskedUrl' && typeof value === 'boolean') {
      draft.keepMaskedUrl = value;
      if (!value) {
        draft.url = '';
        draft.urlDirty = true;
      }
      draft.confirmCredentialRetarget = false;
      this.render(true);
      return;
    }
    else if (field === 'confirmCredentialRetarget' && typeof value === 'boolean') { draft.confirmCredentialRetarget = value; this.render(); return; }
    else if (field === 'confirmMergeConflicts' && typeof value === 'boolean') { draft.confirmMergeConflicts = value; this.render(); return; }
  }

  setEditorTransport(transport: McpTransportKind): void {
    if (!this.state.editor) return;
    this.state.editor.transport = transport;
    this.state.editor.transportDirty = true;
    this.state.editor.confirmCredentialRetarget = false;
    this.render(true);
  }

  addKvRow(kind: 'env' | 'headers'): void {
    if (!this.state.editor) return;
    const row: McpSecretRowDraft = {
      id: `kv_${++this.kvSeq}`,
      key: '',
      existing: false,
      isEnvRef: false,
      preview: '',
      action: 'replace',
      value: '',
    };
    if (kind === 'env') this.state.editor.envRows.push(row);
    else this.state.editor.headerRows.push(row);
    this.render(true);
  }

  updateKvField(kind: 'env' | 'headers', id: string, field: 'key' | 'value', value: string): void {
    const list = kind === 'env' ? this.state.editor?.envRows : this.state.editor?.headerRows;
    const row = list?.find(r => r.id === id);
    if (!row) return;
    if (field === 'key' && !row.existing) row.key = value;
    else if (field === 'value') row.value = value;
  }

  setKvAction(kind: 'env' | 'headers', id: string, action: 'keep' | 'replace' | 'remove'): void {
    const list = kind === 'env' ? this.state.editor?.envRows : this.state.editor?.headerRows;
    if (!list) return;
    const idx = list.findIndex(r => r.id === id);
    if (idx < 0) return;
    const row = list[idx];
    const key = row.key.trim();
    const scopedConflictId = key ? `${kind}:${key}` : '';
    if (!row.existing && action === 'remove') {
      list.splice(idx, 1);
      if (this.state.editor && scopedConflictId) {
        this.state.editor.mergeConflictKeys = this.state.editor.mergeConflictKeys.filter(k => k !== scopedConflictId);
      }
    } else {
      row.action = action;
      if (action === 'keep') {
        row.value = '';
        row.conflictReason = undefined;
        if (this.state.editor && scopedConflictId) {
          this.state.editor.mergeConflictKeys = this.state.editor.mergeConflictKeys.filter(k => k !== scopedConflictId);
        }
      }
    }
    this.render(true);
  }

  armDelete(serverId: string): void {
    this.state.confirmDeleteId = serverId;
    this.state.error = '';
    this.render(true);
  }

  cancelDelete(): void {
    this.state.confirmDeleteId = undefined;
    this.render(true);
  }

  /** 三方合并原始快照、用户草稿与最新快照的凭据列表：自动保留外部并发新增字段，冲突项标出提醒 */
  private mergeSecretRowsThreeWay(
    draftRows: readonly McpSecretRowDraft[],
    originalKeys: readonly string[],
    latestEntries: readonly McpRedactedEntry[],
  ): { rows: McpSecretRowDraft[]; addedExternal: string[]; conflicts: string[] } {
    const origSet = new Set(originalKeys);
    const latestMap = new Map(latestEntries.map(item => [item.key, item]));
    const nextRows: McpSecretRowDraft[] = [];
    const seenKeys = new Set<string>();
    const addedExternal: string[] = [];
    const conflicts: string[] = [];

    for (const row of draftRows) {
      const key = row.key.trim();
      const latest = key ? latestMap.get(key) : undefined;
      if (row.existing) {
        if (latest) {
          seenKeys.add(key);
          // 发生 409 冲突期间用户正在替换/移除已有凭据键：因脱敏值无法判定外部是否也改了该键，显式标出提醒用户核对
          let conflictReason: string | undefined;
          if (row.action === 'replace' || row.action === 'remove') {
            conflicts.push(key);
            conflictReason = '并发修改冲突：请核对是否覆盖外部可能已变更的值';
          }
          nextRows.push({
            ...row,
            isEnvRef: latest.isEnvRef,
            preview: latest.preview,
            conflictReason,
          });
        } else if (row.action === 'replace') {
          // 原项被外部删除但用户主动输入了替换值：显式标出删除与替换冲突，提醒用户确认是否重建或删除
          if (key) {
            seenKeys.add(key);
            conflicts.push(key);
          }
          nextRows.push({
            ...row,
            existing: false,
            isEnvRef: false,
            preview: '',
            conflictReason: '原字段已被外部删除，保存将按新值重新创建；若无需恢复请点删除',
          });
        }
        // 原项已被外部删除且用户原本保持 keep/remove：自然移除
      } else {
        if (key && latest) {
          // 用户新增的键与外部并发新增同名键冲突：保留用户草稿值并标为 existing + 告警提醒
          seenKeys.add(key);
          conflicts.push(key);
          nextRows.push({
            ...row,
            key,
            existing: true,
            isEnvRef: latest.isEnvRef,
            preview: latest.preview,
            action: 'replace',
            conflictReason: '外部并发新增了同名字段，请确认保留外部值还是用草稿覆盖',
          });
        } else {
          if (key) seenKeys.add(key);
          nextRows.push({ ...row, conflictReason: undefined });
        }
      }
    }

    for (const entry of latestEntries) {
      if (seenKeys.has(entry.key)) continue;
      if (!origSet.has(entry.key)) {
        // 外部并发新增的凭据字段：自动按 keep 合并保留，绝不静默删除
        addedExternal.push(entry.key);
        nextRows.push({
          id: `kv_${++this.kvSeq}`,
          key: entry.key,
          existing: true,
          isEnvRef: entry.isEnvRef,
          preview: entry.preview,
          action: 'keep',
          value: '',
        });
      }
    }

    return { rows: nextRows, addedExternal, conflicts };
  }

  async reloadFingerprintForDraft(): Promise<void> {
    if (!this.state.editor) return;
    const ok = await this.loadSnapshot(true, { preserveDraft: true });
    if (!ok) return;
    const draft = this.state.editor;
    const snap = this.state.snapshot;
    if (!draft || !snap) return;
    const notes: string[] = [];
    if (draft.mode === 'edit') {
      const targetName = draft.originalName ?? draft.name;
      // 严格校验原始 serverId + 配置文件路径 + 物理真实路径，防止主配置删除后静默迁移到次级同名配置
      const srv = snap.servers.find(s =>
        s.id === draft.originalServerId
        && s.engine === draft.engine
        && s.scope === 'user'
        && s.name === targetName
        && s.configPath === draft.originalConfigPath
        && s.resolvedConfigPath === draft.originalResolvedConfigPath,
      );
      if (!srv || !srv.writable) {
        this.state.conflictPending = false;
        this.state.error = `目标 MCP 服务 "${targetName}" 所在配置文件已变更、被外部删除或降级为只读，无法沿用旧草稿覆盖，请取消并重新选择目标`;
        this.state.notice = '';
        this.render(true);
        return;
      }
      const prevOriginalIdentity = draft.originalIdentity;
      const nextOriginalIdentity = serverTargetIdentity(srv);
      const latestArgs = [...(srv.args ?? [])];
      const latestArgsText = latestArgs.join('\n');
      const latestCommand = srv.command ?? '';
      const latestCwd = srv.cwd ?? '';
      const latestUrl = srv.url ?? '';
      const latestBearer = srv.bearerTokenEnvVar ?? '';

      const fieldConflicts: string[] = [];
      // 完整三方合并：未编辑字段自动同步最新服务器值（避免覆盖外部禁用/新增 Bearer/修改参数），双边变更标出冲突
      draft.enabled = srv.enabled;
      if (!draft.transportDirty) {
        draft.transport = srv.transport;
      } else if (draft.originalTransport !== srv.transport) {
        fieldConflicts.push('传输方式');
      }
      if (!draft.commandDirty) {
        draft.command = latestCommand;
      } else if (draft.originalCommand !== latestCommand) {
        fieldConflicts.push('启动命令');
      }
      if (!draft.argsDirty) {
        draft.argsText = latestArgsText;
        draft.keepMaskedArgs = Boolean(srv.hasArgSecrets);
      } else if (JSON.stringify(draft.originalArgsSnapshot) !== JSON.stringify(latestArgs)) {
        fieldConflicts.push('命令参数');
      }
      if (!draft.cwdDirty) {
        draft.cwd = latestCwd;
      } else if (draft.originalCwd !== latestCwd) {
        fieldConflicts.push('工作目录');
      }
      if (!draft.urlDirty) {
        draft.url = latestUrl;
        draft.keepMaskedUrl = Boolean(srv.hasUrlSecrets);
      } else if (draft.originalUrl !== latestUrl) {
        fieldConflicts.push('服务 URL');
      }
      if (!draft.bearerDirty) {
        draft.bearerTokenEnvVar = latestBearer;
      } else if ((draft.originalBearerTokenEnvVar ?? '') !== latestBearer) {
        fieldConflicts.push('Bearer 变量');
      }

      const opaqueTargetChanged = Boolean(
        draft.originalTargetFingerprint
        && srv.targetFingerprint
        && draft.originalTargetFingerprint !== srv.targetFingerprint,
      );
      const maskedTargetUnverifiable = Boolean(
        (!draft.originalTargetFingerprint || !srv.targetFingerprint)
        && (draft.hasArgSecrets || draft.hasUrlSecrets || srv.hasArgSecrets || srv.hasUrlSecrets),
      );
      if (
        (prevOriginalIdentity && prevOriginalIdentity !== nextOriginalIdentity)
        || opaqueTargetChanged
        || maskedTargetUnverifiable
      ) {
        draft.externalTargetChanged = true;
        notes.push('外部已变更执行目标或参数，已同步最新目标，请核对并确认后再保存');
      }

      const envMerge = this.mergeSecretRowsThreeWay(draft.envRows, draft.originalEnvKeys, srv.env);
      const headerMerge = this.mergeSecretRowsThreeWay(draft.headerRows, draft.originalHeaderKeys, srv.headers);
      draft.envRows = envMerge.rows;
      draft.headerRows = headerMerge.rows;
      draft.originalEnvKeys = srv.env.map(item => item.key);
      draft.originalHeaderKeys = srv.headers.map(item => item.key);
      draft.originalTransport = srv.transport;
      draft.originalCommand = latestCommand;
      draft.originalArgsSnapshot = latestArgs;
      draft.originalCwd = latestCwd;
      draft.originalUrl = latestUrl;
      draft.originalArgEnvRefs = extractEnvRefNamesForUi(latestArgs);
      draft.originalUrlEnvRefs = srv.urlEnvRefs?.length ? [...srv.urlEnvRefs] : extractEnvRefNamesForUi(latestUrl ? [latestUrl] : []);
      draft.expectedFingerprint = srv.configFingerprint;
      draft.originalIdentity = nextOriginalIdentity;
      draft.originalTargetFingerprint = srv.targetFingerprint;
      draft.originalUrlIdentity = srv.url ? normalizeUrlIdentityForUi(srv.url) : '';
      draft.originalBearerTokenEnvVar = srv.bearerTokenEnvVar;
      draft.hasArgSecrets = Boolean(srv.hasArgSecrets);
      draft.hasArgCredentialRefs = Boolean(srv.hasArgCredentialRefs);
      draft.hasUrlSecrets = Boolean(srv.hasUrlSecrets);
      draft.hasUrlCredentialRefs = Boolean(srv.hasUrlCredentialRefs);
      draft.hasEnvHeaders = Boolean(srv.envHeaders?.length);
      draft.hasNativeAuth = Boolean(srv.hasNativeAuth);
      draft.hasExistingCredentials = Boolean(
        srv.env.length
        || srv.headers.length
        || srv.envHeaders?.length
        || srv.hasArgSecrets
        || srv.hasArgCredentialRefs
        || srv.hasUrlSecrets
        || srv.hasUrlCredentialRefs
        || srv.bearerTokenEnvVar
        || srv.hasNativeAuth,
      );
      draft.confirmCredentialRetarget = false;
      const mergedKeys = [...envMerge.addedExternal, ...headerMerge.addedExternal];
      const conflictIds = [
        ...new Set([
          ...fieldConflicts.map(label => `field:${label}`),
          ...envMerge.conflicts.map(k => `env:${k}`),
          ...headerMerge.conflicts.map(k => `headers:${k}`),
        ]),
      ];
      draft.mergeConflictKeys = conflictIds;
      draft.confirmMergeConflicts = false;
      if (mergedKeys.length) notes.push(`已自动保留外部新增字段：${mergedKeys.join('、')}`);
      if (conflictIds.length) notes.push(`以下字段存在并发变更冲突（含外部修改或删除），请核对并确认后再保存：${conflictIds.map(formatMergeConflictLabel).join('、')}`);
    } else {
      const eng = snap.engines.find(e => e.engine === draft.engine);
      if (!eng || !eng.userConfigWritable) {
        this.state.conflictPending = false;
        this.state.error = '目标 Agent 配置文件当前不可写入或已降级为只读，请取消并检查配置诊断';
        this.state.notice = '';
        this.render(true);
        return;
      }
      draft.expectedFingerprint = eng.userConfigFingerprint;
    }
    this.state.conflictPending = false;
    this.state.error = '';
    this.state.notice = notes.length
      ? `已同步最新配置文件指纹（${notes.join('；')}）。`
      : '已同步最新配置文件指纹并重新核对目标状态，可继续保存草稿。';
    this.render(true);
  }

  async loadSnapshot(forceRefresh: boolean, opts: { preserveDraft?: boolean } = {}): Promise<boolean> {
    if (this.state.remoteBlocked) return false;
    if (typeof this.host.client.cockpitMcps !== 'function') return false;
    const reqSeq = ++this.requestSeq;
    this.state.loading = !forceRefresh && !this.state.snapshot;
    this.state.refreshing = forceRefresh;
    if (!opts.preserveDraft) {
      this.state.error = '';
      this.state.conflictPending = false;
    }
    this.render();
    let ok = false;
    try {
      const snap = forceRefresh && typeof this.host.client.refreshCockpitMcps === 'function'
        ? await this.host.client.refreshCockpitMcps(this.state.projectId)
        : await this.host.client.cockpitMcps(this.state.projectId);
      if (reqSeq !== this.requestSeq || this.host.signal.aborted) return false;
      this.state.snapshot = snap;
      this.state.unsupportedCore = false;
      ok = true;
      if (!this.state.projectId && snap.selectedProjectId) {
        this.state.projectId = snap.selectedProjectId;
      }
      if (!opts.preserveDraft) {
        this.reconcileSelection();
        if (forceRefresh) {
          this.state.notice = '已重新扫描本机各 Agent 原生 MCP 配置。';
        }
      }
    } catch (error) {
      if (reqSeq !== this.requestSeq || this.host.signal.aborted) return false;
      const err = error as Error & { status?: number; code?: string };
      const isProjectNotFound = err.code === 'MCP_PROJECT_NOT_FOUND'
        || err.code === 'PROJECT_NOT_FOUND'
        || /项目/.test(err.message);
      const isResourceNotFound = err.code === 'MCP_SERVER_NOT_FOUND' || err.code === 'MCP_ENGINE_NOT_FOUND';
      if (err.status === 404 && !isProjectNotFound && !isResourceNotFound && !this.state.snapshot) {
        this.state.unsupportedCore = true;
      } else if (err.status === 404 && isProjectNotFound) {
        // 项目失效绝不误判为旧核心不支持 MCP，保留草稿并允许重新选择项目或直接刷新恢复
        this.state.projectId = undefined;
        this.state.error = '所选项目已失效或被移除，请重新选择项目或点击刷新重试';
      } else if (err.status === 403) {
        this.state.remoteBlocked = true;
      } else {
        this.state.error = `读取 MCP 配置失败：${err.message}`;
      }
    } finally {
      if (reqSeq === this.requestSeq && !this.host.signal.aborted) {
        this.state.loading = false;
        this.state.refreshing = false;
        this.host.onStateChanged();
        this.render(true);
      }
    }
    return ok;
  }

  async toggle(serverId: string, enabled: boolean): Promise<void> {
    if (!this.host.isOnline() || this.state.togglingKey || typeof this.host.client.toggleCockpitMcp !== 'function') return;
    const srv = this.state.snapshot?.servers.find(s => s.id === serverId);
    if (!srv || !srv.writable || srv.toggleCapability !== 'native') return;
    this.state.togglingKey = serverId;
    this.state.error = '';
    this.state.notice = '';
    this.render();
    try {
      const res = await this.host.client.toggleCockpitMcp({
        engine: srv.engine,
        name: srv.name,
        enabled,
        expectedFingerprint: srv.configFingerprint,
        ...(this.state.projectId ? { projectId: this.state.projectId } : {}),
      });
      if (this.host.signal.aborted) return;
      this.state.snapshot = res.snapshot;
      this.state.notice = res.result.notice;
      if (res.result.server && (this.state.tab === 'all' || res.result.server.engine === this.state.tab)) {
        // 仅当未选其他引擎或当前在对应引擎 tab 时跟随聚焦，避免跨 Agent 启停切换详情对象
        const currentSelected = res.snapshot.servers.find(s => s.id === this.state.selectedServerId);
        if (!currentSelected || currentSelected.engine === res.result.server.engine) {
          this.state.selectedServerId = res.result.server.id;
        }
      }
      this.reconcileSelection();
    } catch (error) {
      if (!this.host.signal.aborted) {
        this.state.error = `切换 MCP 状态失败：${(error as Error).message}`;
      }
    } finally {
      if (!this.host.signal.aborted) {
        this.state.togglingKey = undefined;
        this.host.onStateChanged();
        this.render(true);
      }
    }
  }

  async saveEditor(): Promise<void> {
    const draft = this.state.editor;
    if (!draft || !this.host.isOnline() || this.state.saving || typeof this.host.client.upsertCockpitMcp !== 'function') return;

    if (draft.externalTargetChanged && !draft.confirmCredentialRetarget) {
      this.state.error = '外部已变更执行目标或参数，请先核对最新目标并勾选确认后再保存';
      this.render(true);
      return;
    }
    if (draft.forceRetargetConfirm && !draft.confirmCredentialRetarget) {
      this.state.error = '执行目标已变更，请先勾选确认保留原有凭据后再保存';
      this.render(true);
      return;
    }
    if (draft.mergeConflictKeys.length > 0 && !draft.confirmMergeConflicts) {
      this.state.error = `字段（${draft.mergeConflictKeys.map(formatMergeConflictLabel).join('、')}）存在并发变更或外部删除冲突，请先核对并勾选确认（或移除冲突项）后再保存`;
      this.render(true);
      return;
    }

    const toMutations = (rows: readonly McpSecretRowDraft[]): McpSecretFieldMutation[] =>
      rows
        .filter(r => r.key.trim().length > 0)
        .map(r => ({
          key: r.key.trim(),
          action: r.action,
          ...(r.action === 'replace' ? { value: r.value } : {}),
        }));

    const activeEngine = this.state.snapshot?.engines.find(e => e.engine === draft.engine);
    const keepOriginalArgs = draft.mode === 'edit' && (draft.keepMaskedArgs || !draft.argsDirty);
    const keepOriginalUrl = draft.mode === 'edit' && (draft.keepMaskedUrl || !draft.urlDirty);
    const payload: CockpitMcpUpsertInput = {
      engine: draft.engine,
      name: draft.name.trim(),
      mode: draft.mode === 'create' ? 'create' : 'update',
      expectedFingerprint: draft.expectedFingerprint,
      transport: draft.transport,
      enabled: draft.enabled,
      ...(draft.transport === 'stdio'
        ? {
          command: draft.command.trim(),
          ...(keepOriginalArgs
            ? { argsAction: 'keep' as const }
            : {
              argsAction: 'replace' as const,
              args: draft.argsText.split(/\r?\n/).filter(line => line.length > 0),
            }),
          ...(activeEngine?.supportsCwd !== false && draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
        }
        : {
          ...(keepOriginalUrl
            ? { urlAction: 'keep' as const }
            : { urlAction: 'replace' as const, url: draft.url.trim() }),
          ...(activeEngine?.engine === 'codex' && draft.bearerTokenEnvVar.trim() ? { bearerTokenEnvVar: draft.bearerTokenEnvVar.trim() } : {}),
        }),
      env: toMutations(draft.envRows),
      ...(draft.transport !== 'stdio' ? { headers: toMutations(draft.headerRows) } : {}),
      ...(draft.confirmCredentialRetarget ? { confirmCredentialRetarget: true } : {}),
      ...(this.state.projectId ? { projectId: this.state.projectId } : {}),
    };

    this.state.saving = true;
    this.state.error = '';
    this.state.conflictPending = false;
    this.state.notice = '';
    this.render(true);
    try {
      const res = await this.host.client.upsertCockpitMcp(payload);
      if (this.host.signal.aborted) return;
      this.state.snapshot = res.snapshot;
      this.state.editor = undefined;
      this.state.notice = res.result.notice;
      if (res.result.server && (this.state.tab === 'all' || res.result.server.engine === this.state.tab)) {
        this.state.selectedServerId = res.result.server.id;
      }
      this.reconcileSelection();
    } catch (error) {
      if (!this.host.signal.aborted) {
        const err = error as Error & { status?: number; code?: string };
        if (err.status === 409 && err.code === 'MCP_CONFIG_CONFLICT') {
          this.state.conflictPending = true;
        } else if (err.code === 'CREDENTIAL_RETARGET_CONFIRM_REQUIRED' && this.state.editor) {
          // 兜底：若后端要求改向确认，前端立即展现确认复选框，确保用户有明确操作入口
          this.state.editor.forceRetargetConfirm = true;
          this.state.editor.confirmCredentialRetarget = false;
        }
        this.state.error = `保存失败：${err.message}`;
      }
    } finally {
      if (!this.host.signal.aborted) {
        this.state.saving = false;
        this.host.onStateChanged();
        this.render(true);
      }
    }
  }

  async confirmDelete(serverId: string): Promise<void> {
    if (!this.host.isOnline() || this.state.saving || typeof this.host.client.deleteCockpitMcp !== 'function') return;
    const srv = this.state.snapshot?.servers.find(s => s.id === serverId);
    if (!srv || !srv.writable) return;
    this.state.saving = true;
    this.state.error = '';
    this.state.notice = '';
    this.render(true);
    try {
      const res = await this.host.client.deleteCockpitMcp({
        engine: srv.engine,
        name: srv.name,
        expectedFingerprint: srv.configFingerprint,
        ...(this.state.projectId ? { projectId: this.state.projectId } : {}),
      });
      if (this.host.signal.aborted) return;
      this.state.snapshot = res.snapshot;
      this.state.confirmDeleteId = undefined;
      this.state.notice = res.result.notice;
      this.reconcileSelection();
    } catch (error) {
      if (!this.host.signal.aborted) {
        this.state.error = `删除失败：${(error as Error).message}`;
      }
    } finally {
      if (!this.host.signal.aborted) {
        this.state.saving = false;
        this.host.onStateChanged();
        this.render(true);
      }
    }
  }

  async reveal(serverId: string): Promise<void> {
    const srv = this.state.snapshot?.servers.find(s => s.id === serverId);
    if (!srv) return;
    const targetPath = srv.resolvedConfigPath || srv.configPath;
    if (!this.host.opener.canOpenPaths || !this.host.opener.revealSkillPath) {
      await this.copyPath(targetPath);
      return;
    }
    try {
      await this.host.opener.revealSkillPath(parentDirOf(targetPath), targetPath);
    } catch (error) {
      this.state.error = `在 Finder 中显示失败：${(error as Error).message}`;
      this.render(true);
    }
  }

  async copyPath(pathValue: string): Promise<void> {
    try {
      await navigator.clipboard?.writeText(pathValue);
      this.state.notice = `已复制路径：${pathValue}`;
      this.render(true);
    } catch {
      this.state.notice = pathValue;
      this.render(true);
    }
  }

  private currentRenderKey(): string {
    const snap = this.state.snapshot;
    return JSON.stringify([
      this.host.isOnline(),
      this.host.opener.canOpenPaths,
      this.state.tab,
      this.state.engineScope,
      this.state.projectId,
      this.state.query,
      this.state.filter,
      this.state.selectedServerId,
      this.state.loading,
      this.state.refreshing,
      this.state.saving,
      this.state.togglingKey,
      this.state.confirmDeleteId,
      this.state.error,
      this.state.conflictPending,
      this.state.notice,
      this.state.unsupportedCore,
      this.state.remoteBlocked,
      this.state.editor ? [
        this.state.editor.mode,
        this.state.editor.engine,
        this.state.editor.transport,
        this.state.editor.keepMaskedArgs,
        this.state.editor.keepMaskedUrl,
        this.state.editor.externalTargetChanged,
        this.state.editor.forceRetargetConfirm,
        this.state.editor.confirmCredentialRetarget,
        this.state.editor.mergeConflictKeys,
        this.state.editor.confirmMergeConflicts,
        this.state.editor.envRows.map(r => [r.id, r.action, r.conflictReason]),
        this.state.editor.headerRows.map(r => [r.id, r.action, r.conflictReason]),
        draftNeedsRetargetConfirm(this.state.editor),
      ] : null,
      snap?.version,
    ]);
  }

  handleCompositionStart(): void {
    this.composing = true;
  }

  handleCompositionEnd(input?: HTMLInputElement | HTMLTextAreaElement): void {
    this.composing = false;
    if (input) this.handleInput(input);
    if (this.pendingRender) {
      this.pendingRender = false;
      this.render(true);
    }
  }

  render(force = false): void {
    const host = this.host.root.querySelector<HTMLElement>('[data-mcps-pane-host]');
    if (!host) return;
    if (!this.host.isActiveView()) return;
    // IME 组字期间严禁整宿主 innerHTML 重建，避免打断输入法并替换原输入节点
    if (this.composing) {
      this.pendingRender = true;
      return;
    }
    const nextKey = this.currentRenderKey();
    if (!force && this.renderKey === nextKey && host.children.length > 0) return;
    this.renderKey = nextKey;

    const activeEl = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
    const activeSelector = activeEl && host.contains(activeEl)
      ? (activeEl.hasAttribute('data-mcp-search')
        ? '[data-mcp-search]'
        : activeEl.getAttribute('data-mcp-field')
          ? `[data-mcp-field="${activeEl.getAttribute('data-mcp-field')}"]`
          : activeEl.getAttribute('data-mcp-kv-id')
            ? `[data-mcp-kv-id="${activeEl.getAttribute('data-mcp-kv-id')}"][data-mcp-kv-field="${activeEl.getAttribute('data-mcp-kv-field')}"]`
            : undefined)
      : undefined;
    const selStart = activeEl && 'selectionStart' in activeEl ? activeEl.selectionStart : null;
    const selEnd = activeEl && 'selectionEnd' in activeEl ? activeEl.selectionEnd : null;
    const workspaceScroll = host.querySelector<HTMLElement>('.mcp-workspace')?.scrollTop ?? 0;
    const listScroll = host.querySelector<HTMLElement>('.mcp-list-pane')?.scrollTop ?? 0;
    const detailScroll = host.querySelector<HTMLElement>('.mcp-detail-body')?.scrollTop ?? 0;

    host.innerHTML = renderMcpsWorkspaceHtml({
      state: this.state,
      canRevealInFinder: this.host.opener.canOpenPaths,
      online: this.host.isOnline(),
      refreshIcon: this.host.refreshIcon,
    });

    const nextWorkspace = host.querySelector<HTMLElement>('.mcp-workspace');
    if (nextWorkspace) nextWorkspace.scrollTop = workspaceScroll;
    const nextList = host.querySelector<HTMLElement>('.mcp-list-pane');
    if (nextList) nextList.scrollTop = listScroll;
    const nextDetail = host.querySelector<HTMLElement>('.mcp-detail-body');
    if (nextDetail) nextDetail.scrollTop = detailScroll;
    if (activeSelector) {
      const nextEl = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(activeSelector);
      if (nextEl) {
        nextEl.focus({ preventScroll: true });
        if (selStart !== null && selEnd !== null && typeof nextEl.setSelectionRange === 'function') {
          try { nextEl.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
        }
      }
    }
  }

  /** 统一处理 MCP 工作区内点击事件（由 cockpit.ts 薄委托，避免 hub 膨胀） */
  handleClick(target: HTMLElement): boolean {
    if (target.dataset.mcpTab) { this.setTab(target.dataset.mcpTab); return true; }
    if (target.dataset.mcpEngineScope === 'active' || target.dataset.mcpEngineScope === 'all') {
      this.setEngineScope(target.dataset.mcpEngineScope);
      return true;
    }
    if (target.hasAttribute('data-mcp-refresh')) { void this.loadSnapshot(true); return true; }
    if (target.hasAttribute('data-mcp-create')) { this.openCreateEditor(); return true; }
    if (target.dataset.mcpSelect) { this.selectServer(target.dataset.mcpSelect); return true; }
    if (target.dataset.mcpEdit) { this.openEditEditor(target.dataset.mcpEdit); return true; }
    if (target.hasAttribute('data-mcp-editor-cancel')) { this.cancelEditor(); return true; }
    if (target.hasAttribute('data-mcp-editor-save')) { void this.saveEditor(); return true; }
    if (target.hasAttribute('data-mcp-reload-fingerprint')) { void this.reloadFingerprintForDraft(); return true; }
    if (target.dataset.mcpTransport === 'stdio' || target.dataset.mcpTransport === 'http' || target.dataset.mcpTransport === 'sse') {
      this.setEditorTransport(target.dataset.mcpTransport);
      return true;
    }
    if (target.dataset.mcpAddKv === 'env' || target.dataset.mcpAddKv === 'headers') {
      this.addKvRow(target.dataset.mcpAddKv);
      return true;
    }
    if (target.dataset.mcpKvAction && target.dataset.mcpKvKind && target.dataset.mcpKvId) {
      const kind = target.dataset.mcpKvKind === 'headers' ? 'headers' : 'env';
      const action = target.dataset.mcpKvAction === 'replace'
        ? 'replace'
        : target.dataset.mcpKvAction === 'remove'
          ? 'remove'
          : 'keep';
      this.setKvAction(kind, target.dataset.mcpKvId, action);
      return true;
    }
    if (target.dataset.mcpToggle) {
      void this.toggle(target.dataset.mcpToggle, target.dataset.mcpToggleNext === 'true');
      return true;
    }
    if (target.dataset.mcpDeleteArm) { this.armDelete(target.dataset.mcpDeleteArm); return true; }
    if (target.hasAttribute('data-mcp-delete-cancel')) { this.cancelDelete(); return true; }
    if (target.dataset.mcpDeleteConfirm) { void this.confirmDelete(target.dataset.mcpDeleteConfirm); return true; }
    if (target.dataset.mcpReveal) { void this.reveal(target.dataset.mcpReveal); return true; }
    if (target.dataset.mcpCopyPath) { void this.copyPath(target.dataset.mcpCopyPath); return true; }
    return false;
  }

  /** 统一处理 MCP 工作区内 input 事件 */
  handleInput(input: HTMLInputElement | HTMLTextAreaElement): boolean {
    if (input.hasAttribute('data-mcp-search')) {
      this.setQuery(input.value);
      return true;
    }
    if (input.dataset.mcpField) {
      this.updateEditorField(input.dataset.mcpField, input.value);
      return true;
    }
    if (input.dataset.mcpKvField && input.dataset.mcpKvKind && input.dataset.mcpKvId) {
      const kind = input.dataset.mcpKvKind === 'headers' ? 'headers' : 'env';
      const field = input.dataset.mcpKvField === 'key' ? 'key' : 'value';
      this.updateKvField(kind, input.dataset.mcpKvId, field, input.value);
      return true;
    }
    return false;
  }

  /** 统一处理 MCP 工作区内 change 事件 */
  handleChange(input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): boolean {
    if (input.hasAttribute('data-mcp-project')) {
      this.setProject(input.value);
      return true;
    }
    if (input.hasAttribute('data-mcp-filter')) {
      this.setFilter(input.value as McpsStatusFilter);
      return true;
    }
    if (input.dataset.mcpField) {
      const isCheckbox = input.tagName === 'INPUT' && (input as HTMLInputElement).type === 'checkbox';
      const val = isCheckbox ? (input as HTMLInputElement).checked : input.value;
      this.updateEditorField(input.dataset.mcpField, val);
      return true;
    }
    return false;
  }
}
