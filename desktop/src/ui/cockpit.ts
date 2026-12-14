import { CollaborationPanel, newPolicy, settingsButtons, type Scope } from './collaboration-settings.js';
import type { TaskCommand } from '../../../src/task-center/collaboration-v3.js';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { CoreClient, type HealthCapabilitiesResponse } from '../api.js';
import {
  DESKTOP_EXPECTED_CORE,
  evaluateCoreSyncState,
  isLegacyCollabPatchError,
  restartAndWaitForCore,
  stripLegacyCollabV2Fields,
  type CoreSyncState,
  type ExpectedCoreVersion,
} from '../core-sync.js';
import { formatMobileActor } from '../timeline.js';
import { deleteToken, loadPreference, rememberTheme, savePreference, savedTheme } from '../credentials.js';
import { LiveBoard, type ConnectionState } from '../live-board.js';
import { AuthError, StreamGoneError, StreamUnsupportedError, streamSessionEvents } from '../sse.js';
import { CockpitNotificationTracker, sendCockpitNotification, shouldSuppressCockpitNotification } from '../notifications.js';
import { desktopSessionTerminal, type SessionTerminal, type TerminalSession } from '../session-terminal.js';
import { adaptEffortForModel, adaptServiceTierForModel, agentDisplayName, agentsForProject, applySessionStreamPatch, buildProcessBlocks, cockpitProjects, disambiguateProjectNames, projectRowTooltip, reorderProjectIds, SessionViewCache, summarizeProjectAdd, type CockpitEngineId, type CockpitProjectAccountPolicy, type CockpitProjectInspectResult, type CockpitProjectRemoveResponse, coercePermissionMode, countActiveLocalSessions, defaultPermissionModeForEngine, diffFileStatusLabel, effectiveAgentModels, effectiveSessionWorkspaceMode, engineLabel, contextThreshold, formatContextTokens, formatServiceTierCopy, formatServiceTierDisabledReason, formatSessionContextUsage, promptCacheLines, formatSessionModelHint, formatWorktreeChangeStatus, groupActiveSessionsByProject, isArchivedSession, isValidSessionModelDraft, isWorktreePinned, isWorktreeUnloaded, normalizeSystemEvents, permissionModeLabel, permissionModes, permissionModesForEngine, resolveDefaultWorkspaceMode, resolveModelEffortMeta, resolveModelServiceTierMeta, resolveNewSessionProject, RUNNING_SILENCE_HINT_MS, runningSilenceMs, sessionDuration, sessionGroups, sessionLabel, sessionModelOptions, sessionStatusDot, shortModelLabel, skillCatalogVersionKey, splitDiffFilePath, suggestWorktreeBranchName, type ActivityIconKind, type CockpitAgent, type CockpitEngineStatus, type CockpitItem, type CockpitProject, type CockpitSnapshot, type DisplaySystemEvent, type InterventionCategory, type LocalDiffResponse, type ProcessBlock, type ProcessInventoryResponse, type ResolvedEffortMeta, type ResolvedServiceTierMeta, type SessionAttachment, type SessionDeletePreview, type SessionEffortState, type SessionInput, type SessionInputSkill, type SessionModelOption, type SessionModelState, type SessionNativeAgentInfo, type SessionRound, type SessionServiceTierState, type SessionStep, type SessionStreamPatch, type SessionSystemEvent, type SkillEngine, type WorktreeCleanupTarget, type WorktreeFile, type WorktreeInventoryItem, type WorktreeTreeResponse, latestSessionTokenSpeed, roundTokenSpeed } from '../cockpit.js';
import type { EnginesAccountsController } from './engines-accounts-controller.js';
import { formatGoalElapsed, formatGoalTokenProgress, goalStatusLabel, mergeSessionRoundsByNumber, parseTokenBudgetInput, protocolDisplayLabel, safetyTierLabel, supportsGoalMode, supportsNativeResume, delegationStatusLabel, formatDelegationElapsed, isActiveDelegationStatus, isCollabCallbackText, normalizeCollaborationStrategyScopeUi, normalizeCollaborationStrategyUi, parseCollabCallbackSummary, partitionSessionDelegations, partitionSystemEvents, resolveEffectiveReviewers, reviewerEffortOptions, type CollaborationPresetRecord, type DelegationRecord, type SessionCollaborationState, type StageCollaborationPatch } from '../cockpit.js';
import { formatBudgetForInput, goalDockBarHtml, type GoalEditDraft } from './goal-bar.js';
import { composerAddControlHtml, composerGoalActiveChipHtml, type ComposerAddControlState, type ComposerAddScope } from './composer-add-menu.js';
import {
  activeDelegationsConfirmHtml,
  buildDelegationWorkbenchParts,
  collabAgentsListSig,
  collabAllowedAgentListHtml,
  collabCallbackInputHtml,
  collaborationComposerControlHtml,
  collaborationDockBarHtml,
  collaborationReviewersHtml,
  collaborationScopeNoteText,
  collaborationTimelineWorkbenchHtml,
  collaborationToggleMeta,
  delegationApprovalCardsHtml,
  delegationFeedCardsHtml,
  delegationWorkbenchHtml,
  nativeSubagentWorkbenchHtml,
  reviewerAgentOptionsHtml,
  reviewerEffortButtonsHtml,
  reviewerModelOptionsHtml,
  roundCollaborationStepperHtml,
  sessionOverviewAnchorHtml,
} from './delegation-ui.js';
import { formatWorktreeBytes, isBlockedInventoryItem, isDirtyInventoryItem, WORKTREE_KIND_LABELS } from './worktrees-settings.js';
import { processesDialogHtml, type ProcessPolicyDraft } from './processes-settings.js';
import type { MobileSettingsController } from './mobile-settings.js';
import type { CollaborationReturnTarget, CollaborationReviewerSpec, CollaborationStrategy, CollaborationStrategyScope, CoreRestartRunningSession, SessionCollaborationPolicy, SessionCollaborationPolicyInput, TaskEvent, WorkspaceMode } from '../types.js';
import { questionCardHtml, readAllQuestionDrafts, readQuestionAnswers } from './question-card.js';
import { callsign, esc, since } from './dom.js';
import { applyFixedViewportCoords } from './popover-position.js';
import { agentEngineClass, agentEngineIcon, ARMIL_PLAN_CORE_ICON, CODE_BLOCK_ICONS, GOAL_ICONS, ICONS } from './icons.js';
import {
  composerButton,
  formatHandoffSelectionSpec,
  handoffDividerText,
  pointInSafeTriangle,
  resolveHandoffPayloadModelEffort,
  switchMenu,
  type ArmedHandoff,
  type ComposerButtonMode,
  type HandoffMode,
} from '../session-switch.js';
import { ComposerAttachments, composerAttachmentsHtml, inputAttachmentsHtml, transferFiles, type ComposerAttachment } from '../attachments.js';
import { classifyHref, fileSizeLabel, isImagePath, linkifyText, looksLikeFilePath, parseFileRef, pathCrumbs, resolveRelativePath, splitUrlTail, stepFilePaths, type FileRef } from '../links.js';
import { desktopOpener, isLoopbackCoreUrl, type ExternalFileApp, type NativeOpener } from '../native-open.js';
import {
  activeWorkbenchTab,
  buildWorkbenchTree,
  clampWorkbenchWidthPct,
  closeWorkbenchTab,
  collabTimelineTabId,
  computeChangedLines,
  createWorkbenchState,
  delegationDiffTabId,
  delegationTabId,
  diffTabId,
  dirtyFileTabs,
  fileTabId,
  flattenVisibleTreeNodes,
  formatFileLineQuote,
  insertQuoteIntoText,
  isFileTabDirty,
  loadWorkbenchAutoSave,
  loadWorkbenchTreeOpen,
  loadWorkbenchWidthPct,
  nativeSubagentTabId,
  parseUnifiedPatch,
  readOnlyReasonMessage,
  reconstructOriginalFromPatch,
  saveWorkbenchAutoSave,
  saveWorkbenchTreeOpen,
  saveWorkbenchWidthPct,
  upsertWorkbenchTab,
  WORKBENCH_AUTO_COLLAPSE_NAV_PX,
  WORKBENCH_AUTOSAVE_DEBOUNCE_MS,
  WORKBENCH_DEFAULT_WIDTH_PCT,
  WORKBENCH_OVERLAY_MAX_PX,
  workbenchTabLabel,
  workbenchTabTitle,
  type PatchDiffViewMode,
  type WorkbenchCollabTimelineTab,
  type WorkbenchDelegationTab,
  type WorkbenchDiffTab,
  type WorkbenchDiffViewMode,
  type WorkbenchFileTab,
  type WorkbenchLineRange,
  type WorkbenchNativeSubagentTab,
  type WorkbenchState,
} from '../workbench.js';
import { createLazyCodeMirrorPatchDiffHost, defaultFileEditorHostFactory, isJsdomEnvironment, type FileEditorHostFactory, type FileEditorHostInstance, type PatchDiffHostInstance } from './file-editor-loader.js';
import { extractMatchedSkills, parseLeadingGoalCommand, parseLeadingNativeCommand, recordRecentModel } from '../slash.js';
import {
  enforceComposerMaxLength,
  getComposerSelection,
  handleComposerCopyOrCut,
  handleComposerKeydown,
  handleComposerPasteText,
  handleComposerTokenClick,
  isComposerDisabled,
  readComposerValue,
  recordComposerUndo,
  resetComposerUndo,
  serializeComposerForSubmit,
  setComposerSelection,
  setComposerValue,
  syncComposerDisabled,
  syncMirrorTextarea,
} from './composer-editor.js';
import type { SkillsStatusFilter, SkillsViewTab } from './skills.js';
import type { SkillsController } from './skills-controller.js';
import { SlashController, type SlashCapabilities } from './slash-controller.js';
import { SessionLogScroll } from './session-log-scroll.js';

const ENGINE_LAZY_REFRESH_MAX_AGE_MS = 5 * 60_000;
const ENGINE_LAZY_REFRESH_COOLDOWN_MS = 60_000;

/** 输入框的「添加附件」按钮与隐藏的文件选择框；截图也可以直接粘贴、文件可以拖进输入框 */
/** 圆形按钮的图标：↑ 发送 / 追加，■ 打断，⇄ 交接 */
const ROUND_BUTTON_ICONS: Record<ComposerButtonMode, string> = (() => {
  const svg = (body: string) => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">${body}</svg>`;
  const up = svg('<path d="M8 12.8V3.6M4 7.4 8 3.4l4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>');
  const swap = svg('<path d="M3 5.4h9.4M10 2.9l2.5 2.5L10 7.9M13 10.6H3.6M6 8.1l-2.5 2.5L6 13.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>');
  return { idle: up, send: up, append: up, interrupt: svg('<rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.4" fill="currentColor"/>'), switch: swap, 'switch-queued': swap };
})();
const HANDOFF_ICONS = {
  chevRight: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>',
  clock: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>',
  fork: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.5" cy="3.8" r="1.6"/><circle cx="11.5" cy="3.8" r="1.6"/><circle cx="8" cy="12.2" r="1.6"/><path d="M4.5 5.4v1.4a2.2 2.2 0 0 0 2.2 2.2h2.6a2.2 2.2 0 0 0 2.2-2.2V5.4M8 9v1.6"/></svg>',
  handoff: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5.5h9.5m0 0-2.5-2.3m2.5 2.3-2.5 2.3M13 10.5H3.5m0 0 2.5-2.3m-2.5 2.3 2.5 2.3"/></svg>',
} as const;
const RAIL_ICONS = {
  chat: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v6A2.5 2.5 0 0 1 13.5 14H8.5L4.5 17v-3.2A2.5 2.5 0 0 1 4 11.5v-6Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  skills: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true"><path d="m10 2.8 1.9 4.4 4.7.5-3.5 3.2 1 4.7L10 13.2l-4.1 2.4 1-4.7-3.5-3.2 4.7-.5L10 2.8Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  factory: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true"><path d="M3 16.5V9.5l4.5 2.2V9.5l4.5 2.2V5.5h5v11H3Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M14.5 8.5h.01M14.5 11.5h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  engines: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true"><rect x="6" y="6" width="8" height="8" rx="1.8" stroke="currentColor" stroke-width="1.5"/><path d="M8 2.8v2.2M12 2.8v2.2M8 15v2.2M12 15v2.2M2.8 8H5M2.8 12H5M15 8h2.2M15 12h2.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  sun: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="3.5" stroke="currentColor" stroke-width="1.5"/><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  moon: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true"><path d="M15.8 12.6A6.5 6.5 0 0 1 7.4 4.2a6.5 6.5 0 1 0 8.4 8.4Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  system: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="6.5" stroke="currentColor" stroke-width="1.5"/><path d="M10 3.5a6.5 6.5 0 0 1 0 13V3.5Z" fill="currentColor"/></svg>',
  core: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true"><rect x="3.5" y="4" width="13" height="5" rx="1.5" stroke="currentColor" stroke-width="1.5"/><rect x="3.5" y="11" width="13" height="5" rx="1.5" stroke="currentColor" stroke-width="1.5"/><circle cx="6.5" cy="6.5" r="0.9" fill="currentColor"/><circle cx="6.5" cy="13.5" r="0.9" fill="currentColor"/></svg>',
  refresh: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.5v2.7h-2.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chevronLeft: '<svg class="cockpit-me-chevron" viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true"><path d="M7.5 2.5 4 6l3.5 3.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chevronRight: '<svg class="cockpit-me-chevron" viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  check: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M3.2 8.4 6.4 11.6 12.8 4.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  archive: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><rect x="2" y="2.8" width="12" height="3" rx="1" stroke="currentColor" stroke-width="1.3"/><path d="M3.2 5.8v6.4A1.2 1.2 0 0 0 4.4 13.4h7.2a1.2 1.2 0 0 0 1.2-1.2V5.8M6.4 8.8h3.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  unarchive: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><rect x="2" y="2.8" width="12" height="3" rx="1" stroke="currentColor" stroke-width="1.3"/><path d="M3.2 5.8v6.4A1.2 1.2 0 0 0 4.4 13.4h7.2a1.2 1.2 0 0 0 1.2-1.2V5.8M8 11.4V7.8m0 0-1.6 1.6M8 7.8l1.6 1.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  unload: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M8 2.6v6.6m0 0-2.4-2.4M8 9.2l2.4-2.4M2.8 11.4v1.2a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1v-1.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  rehydrate: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M8 10.6V4m0 0L5.6 6.4M8 4l2.4 2.4M2.8 11.4v1.2a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1v-1.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  lock: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.6" rx="1.4" stroke="currentColor" stroke-width="1.3"/><path d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  unlock: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.6" rx="1.4" stroke="currentColor" stroke-width="1.3"/><path d="M5.4 7V5.2a2.6 2.6 0 0 1 4.9-1.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  trash: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M2.8 4.4h10.4M6 4.4V3.2a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.2m-5.6 0 .5 8a1.2 1.2 0 0 0 1.2 1.1h3.8a1.2 1.2 0 0 0 1.2-1.1l.5-8M6.6 7v4.2M9.4 7v4.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  model: '<svg viewBox="0 0 18 18" width="15" height="15" fill="none" aria-hidden="true"><path d="M9 2.2 14.8 5.5v6.9L9 15.8 3.2 12.4V5.5L9 2.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M9 9.1 14.8 5.5M9 9.1 3.2 5.5M9 9.1v6.7" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/></svg>',
  bolt: '<svg viewBox="0 0 18 18" width="15" height="15" fill="none" aria-hidden="true"><path d="M10.2 2.2 4.3 10h4.3l-.8 5.8 5.9-7.8H9.4l.8-5.8Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/></svg>',
  boltFilled: '<svg viewBox="0 0 18 18" width="15" height="15" fill="none" aria-hidden="true"><path d="M10.2 2.2 4.3 10h4.3l-.8 5.8 5.9-7.8H9.4l.8-5.8Z" fill="currentColor" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>',
  // 项目文件夹：Reicon 风格 1.5px 线描图标（关闭态与展开态）
  folder: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.6 5.4A1.6 1.6 0 0 1 4.2 3.8h3.1c.42 0 .82.18 1.1.5l.8.9h4.6a1.6 1.6 0 0 1 1.6 1.6v6a1.6 1.6 0 0 1-1.6 1.6H4.2a1.6 1.6 0 0 1-1.6-1.6V5.4Z"/></svg>',
  folderOpen: '<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.6 12.8V5.4A1.6 1.6 0 0 1 4.2 3.8h3.1c.42 0 .82.18 1.1.5l.8.9h4.4a1.5 1.5 0 0 1 1.5 1.5v1.1"/><path d="M2.6 12.8a1.4 1.4 0 0 0 1.4 1.4h9.6a1.4 1.4 0 0 0 1.36-1.08l.9-3.9A1.2 1.2 0 0 0 14.7 7.8H4.6a1.4 1.4 0 0 0-1.36 1.08l-.64 3.92Z"/></svg>',
};
const WB_ICONS = {
  file: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/></svg>',
  folder: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.5A2 2 0 0 1 5 4.5h4.2l2 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
  diff: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v8M8 9h8M8 17h8"/></svg>',
  search: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>',
  expand: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6"/></svg>',
  restore: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 10h5V5M10 14H5v5M14 10l6-6M10 14l-6 6"/></svg>',
  close: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  chevronDown: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  chevronRight: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
  tree: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>',
  undo: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>',
  redo: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/></svg>',
  quote: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/></svg>',
};
const HEAD_ICONS = {
  more: '<svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor" aria-hidden="true"><circle cx="4.5" cy="10" r="1.35"/><circle cx="10" cy="10" r="1.35"/><circle cx="15.5" cy="10" r="1.35"/></svg>',
  diff: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 4.5v6.5M6.75 7.75h6.5M6.75 14.5h6.5"/></svg>',
  files: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3.5" width="14" height="13" rx="2.2"/><path d="M12.5 3.5v13"/></svg>',
  accept: '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="6.8"/><path d="m7.2 10.2 2 2 3.8-4.1"/></svg>',
  apply: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v7.5m0 0-2.6-2.6M8 10l2.6-2.6M3 12.8h10"/></svg>',
  branch: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="6.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 8.1a3 3 0 0 1-3 3H4.5"/></svg>',
  external: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 3H13v3.5M13 3 7.5 8.5M11.5 9.2v2.6A1.2 1.2 0 0 1 10.3 13H4.2A1.2 1.2 0 0 1 3 11.8V5.7a1.2 1.2 0 0 1 1.2-1.2h2.6"/></svg>',
  sleep: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.6 9.8A5.1 5.1 0 0 1 6.2 3.4a5.1 5.1 0 1 0 6.4 6.4Z"/></svg>',
};
const PERMISSION_DETAILS = {
  default: {
    description: '由你逐项批准需要授权的操作',
    icon: '<svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true"><path d="M6.5 10V5.5a1.25 1.25 0 0 1 2.5 0V10m0-4.5V3.8a1.25 1.25 0 0 1 2.5 0V10m0-4.5a1.25 1.25 0 0 1 2.5 0v5m0-2.7a1.25 1.25 0 0 1 2.5 0v4.4a5.6 5.6 0 0 1-10.4 2.9l-2.6-4.3a1.3 1.3 0 0 1 2.1-1.5l.9 1.2Z" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  auto: {
    description: '自动判断操作风险，必要时请求批准',
    icon: '<svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true"><path d="m10 2.5 6.5 2.8v4.3c0 3.8-2.6 6.3-6.5 7.9-3.9-1.6-6.5-4.1-6.5-7.9V5.3L10 2.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="m7 10 2 2 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
  bypassPermissions: {
    description: '不再请求批准，允许访问本机文件和网络',
    icon: '<svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true"><path d="m10 2.5 6.5 2.8v4.3c0 3.8-2.6 6.3-6.5 7.9-3.9-1.6-6.5-4.1-6.5-7.9V5.3L10 2.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M10 6.5v4.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="10" cy="13.4" r=".9" fill="currentColor"/></svg>',
  },
};
/** 零依赖统一 Diff 语法着色：输出与 highlight.js diff 一致的 `.hljs-addition` / `.hljs-deletion` / `.hljs-meta` 标记并严格转义 */
function highlightUnifiedDiff(patch: string): string {
  if (!patch) return '';
  const lines = patch.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      line.startsWith('@@')
      || line.startsWith('diff --git ')
      || line.startsWith('index ')
      || line.startsWith('--- ')
      || line.startsWith('+++ ')
      || line.startsWith('new file mode ')
      || line.startsWith('deleted file mode ')
      || line.startsWith('rename ')
      || line.startsWith('similarity ')
    ) {
      lines[i] = `<span class="hljs-meta">${esc(line)}</span>`;
    } else if (line.startsWith('+')) {
      lines[i] = `<span class="hljs-addition">${esc(line)}</span>`;
    } else if (line.startsWith('-')) {
      lines[i] = `<span class="hljs-deletion">${esc(line)}</span>`;
    } else {
      lines[i] = esc(line);
    }
  }
  return lines.join('\n');
}

/** 回复用的 Markdown 解析：Markdown 语法的图片带上标记，原样写进回复的 HTML <img> 不显示 */
const replyMarkdown = new Marked({ renderer: {
  image({ href, title, text }) { return `<img data-md-image src="${esc(href)}" alt="${esc(text)}"${title ? ` title="${esc(title)}"` : ''}>`; },
} });

/** 对话过程流、压缩行、文件链接与改动卡片共用的一套线描小图标 */
const FLOW_ICONS = {
  compact: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3.5h10M3 12.5h10M8 5.2v2.1m0 0-1.6-1.4M8 7.3l1.6-1.4M8 10.8V8.7m0 0-1.6 1.4M8 8.7l1.6 1.4"/></svg>',
  reasoning: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.6 10.6c-.9-.6-1.6-1.7-1.6-3a4 4 0 1 1 8 0c0 1.3-.7 2.4-1.6 3-.4.3-.7.8-.7 1.4H6.3c0-.6-.3-1.1-.7-1.4Z"/><path d="M6.4 13.8h3.2"/></svg>',
  edit: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.3 2.4a1.5 1.5 0 0 1 2.1 2.1L5.6 12.3l-2.9.8.8-2.9 7.8-7.8Z"/></svg>',
  read: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.8A1.8 1.8 0 0 1 4.3 2H8v11.5H4.3a1.8 1.8 0 0 0-1.8 1.3V3.8Zm11 0A1.8 1.8 0 0 0 11.7 2H8v11.5h3.7a1.8 1.8 0 0 1 1.8 1.3V3.8Z"/></svg>',
  search: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/></svg>',
  command: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><path d="m5 6.3 2.2 1.9L5 10.1M8.6 10.1h2.4"/></svg>',
  other: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.4 3.1a3.2 3.2 0 0 0-3.9 4.3L2.8 11a1.3 1.3 0 1 0 1.8 1.8l3.7-3.7a3.2 3.2 0 0 0 4.3-3.9L10.9 7 9 5.1l1.4-2Z"/></svg>',
  image: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.6" width="11.6" height="10.8" rx="2"/><circle cx="5.8" cy="6" r="1"/><path d="m2.5 11.4 3.2-3 2.5 2.4 2.1-1.9 3.2 2.8"/></svg>',
  diff: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2" width="11" height="12" rx="2"/><path d="M8 5v3.6M6.2 6.8h3.6M6.2 11h3.6"/></svg>',
  folder: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.3A1.5 1.5 0 0 1 3.5 2.8h2.6l1.3 1.4h5.1A1.5 1.5 0 0 1 14 5.7v6A1.5 1.5 0 0 1 12.5 13.2h-9A1.5 1.5 0 0 1 2 11.7V4.3Z"/></svg>',
  file: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/><path d="M9 2v3.5h3.5"/></svg>',
  chevRight: '<svg class="session-flow-chevron" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 2.8 3.2 3.2-3.2 3.2"/></svg>',
  chevDown: '<svg class="session-flow-chevron-down" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m2.8 4.4 3.2 3.2 3.2-3.2"/></svg>',
  chevUp: '<svg class="session-flow-chevron-up" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m2.8 7.6 3.2-3.2 3.2 3.2"/></svg>',
  close: '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="m3 3 6 6M9 3 3 9"/></svg>',
  arrowDown: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.2v9.2M4.3 8.8 8 12.5l3.7-3.7"/></svg>',
  spinner: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.6"/><path d="M13.5 8A5.5 5.5 0 0 0 8 2.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
} as const;

const EXTENSIONLESS_FILE_NAMES = new Set([
  'makefile', 'dockerfile', 'license', 'readme', 'changelog', 'procfile', 'justfile',
  'gemfile', 'rakefile', 'brewfile', 'caddyfile', 'vagrantfile', 'jenkinsfile',
  'codeowners', 'authors', 'notice', 'copying',
]);

function fileLinkIcon(path: string): string {
  const clean = path.trim();
  if (clean.endsWith('/')) return FLOW_ICONS.folder;
  const base = clean.split('/').pop() ?? '';
  if (!base) return FLOW_ICONS.folder;
  if (EXTENSIONLESS_FILE_NAMES.has(base.toLowerCase())) return FLOW_ICONS.file;
  if (!base.includes('.')) return FLOW_ICONS.folder;
  if (isImagePath(clean)) return FLOW_ICONS.image;
  return FLOW_ICONS.file;
}

/** 把链接标成 worktree 里的文件：点击时在文件查看框里打开（见 `CockpitApp.openLink`） */
function markFileLink(link: HTMLAnchorElement, ref: FileRef, withIcon = true): void {
  link.dataset.linkKind = 'file'; link.dataset.filePath = ref.path;
  if (ref.line) link.dataset.fileLine = String(ref.line);
  if (ref.endLine) link.dataset.fileEnd = String(ref.endLine);
  link.classList.add('session-file-link');
  link.title = `在 Armil 里查看 ${ref.path}${ref.line ? `:${ref.line}${ref.endLine ? `-${ref.endLine}` : ''}` : ''}`;
  if (withIcon && !link.querySelector('.session-file-link-icon')) {
    const iconSpan = document.createElement('span');
    iconSpan.className = 'session-file-link-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.innerHTML = fileLinkIcon(ref.path);
    link.prepend(iconSpan);
  }
}

/** DOMPurify 默认协议白名单补充 file:，交由紧随其后的 classifyHref 严格分流；javascript:/data:text 等危险协议仍被剥离 */
const SESSION_MD_URI_REGEXP = /^(?:(?:(?:f|ht)tps?|file|mailto|tel|callto|sms|cid|xmpp|matrix):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

const SESSION_MARKDOWN_CACHE_MAX = 500;
const SESSION_MARKDOWN_MAX_INPUT_CHARS = 200_000;
const SESSION_MARKDOWN_CACHE_MAX_CHARS = 8_000_000;
const sessionMarkdownCache = new Map<string, { html: string; chars: number }>();
let sessionMarkdownCacheChars = 0;

const MD_REF_DEF_RE = /^[ \t]{0,3}\[[^\]]+\]:[ \t]*/m;
const MD_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const MD_LIST_LINE_RE = /^[ \t]{0,3}(?:[-*+]\s|\d+[.)]\s)/;
const MD_HTML_BLOCK_START_RE = /^[ \t]{0,3}<(?:details|table|div|section|article|aside|nav|header|footer|pre|script|style|blockquote|ul|ol|dl|figure|svg|!--)\b/i;
const MD_TAG_A_RE = /<a[\s>]/i;
const MD_TAG_CODE_RE = /<code[\s>]/i;
const MD_TAG_IMG_RE = /<img[\s>]/i;
const MD_TAG_PRE_RE = /<pre[\s>]/i;
/** 围栏代码块写的语言（marked 输出 `<code class="language-xxx">`） */
const CODE_LANG_RE = /(?:^|\s)language-([\w+#.-]+)/;

/**
 * 给代码块套上外壳：顶部写语言，围栏没写语言时只在右上角留复制按钮；复制按钮平时隐藏，悬停或键盘聚焦时出现。
 * 在 DOMPurify 之后加（净化规则不允许 button，回复正文里写的按钮照旧被剥掉），点击由 `CockpitApp.copyCodeBlock` 处理。
 */
function wrapCodeBlock(pre: HTMLPreElement): void {
  if (pre.parentElement?.classList.contains('session-code')) return;
  const doc = pre.ownerDocument;
  const lang = CODE_LANG_RE.exec(pre.querySelector('code')?.className ?? '')?.[1] ?? '';
  const wrap = doc.createElement('div');
  wrap.className = lang ? 'session-code' : 'session-code is-bare';
  const head = doc.createElement('div');
  head.className = 'session-code-head';
  if (lang) {
    const label = doc.createElement('span');
    label.className = 'session-code-lang';
    label.textContent = lang;
    head.append(label);
  }
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'session-code-copy';
  button.dataset.codeCopy = '';
  button.setAttribute('aria-label', '复制代码');
  button.innerHTML = `<span class="reicon-box" aria-hidden="true">${CODE_BLOCK_ICONS.copy}</span><span class="session-code-copy-label">复制</span>`;
  head.append(button);
  pre.replaceWith(wrap);
  wrap.append(head, pre);
}

/**
 * 将长篇 Markdown 按安全顶层空行切分为独立块（严格避开围栏代码块、松散列表、缩进代码块、引用块、HTML 块与引用链接定义），
 * 使流式输出期间已完成的稳定前序块命中 O(1) LRU 缓存，仅重解析末尾活跃块。
 */
function splitMarkdownBlocks(text: string): string[] | null {
  if (text.length < 256 || !text.includes('\n\n') || MD_REF_DEF_RE.test(text)) return null;
  const lines = text.split('\n');
  const blocks: string[] = [];
  let startLine = 0;
  let fenceChar = '';
  let fenceLen = 0;
  let blockHasList = false;
  let lastNonEmptyLine = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceChar) {
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed[0] === fenceChar) {
        let allFence = true;
        for (let k = 0; k < trimmed.length; k++) {
          if (trimmed[k] !== fenceChar) { allFence = false; break; }
        }
        if (allFence) { fenceChar = ''; fenceLen = 0; }
      }
      if (trimmed) lastNonEmptyLine = line;
      continue;
    }

    const fenceMatch = MD_FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (marker[0] !== '`' || !line.slice(fenceMatch[0].length).includes('`')) {
        fenceChar = marker[0];
        fenceLen = marker.length;
        lastNonEmptyLine = line;
        continue;
      }
    }

    if (MD_HTML_BLOCK_START_RE.test(line)) return null;

    if (line.trim() === '') {
      // 跳过连续空行，窥视下一条非空行决定此处是否为安全的顶层块边界
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx].trim() === '') nextIdx++;
      if (nextIdx >= lines.length) break;
      const nextLine = lines[nextIdx];
      const nextIndented = nextLine[0] === ' ' || nextLine[0] === '\t';
      const nextIsList = MD_LIST_LINE_RE.test(nextLine);
      const nextIsQuote = nextLine.trimStart().startsWith('>');
      const prevWasQuote = lastNonEmptyLine.trimStart().startsWith('>');
      const unsafeBoundary = nextIndented
        || (blockHasList && nextIsList)
        || (prevWasQuote && nextIsQuote);
      if (!unsafeBoundary && i > startLine) {
        blocks.push(lines.slice(startLine, nextIdx).join('\n'));
        startLine = nextIdx;
        blockHasList = false;
        lastNonEmptyLine = '';
      }
      i = nextIdx - 1;
      continue;
    }

    if (MD_LIST_LINE_RE.test(line)) blockHasList = true;
    lastNonEmptyLine = line;
  }

  if (!blocks.length) return null;
  if (startLine < lines.length) blocks.push(lines.slice(startLine).join('\n'));
  return blocks.length > 1 ? blocks : null;
}

function putSessionMarkdownCache(cacheKey: string, html: string): void {
  const chars = cacheKey.length + html.length;
  if (chars > SESSION_MARKDOWN_CACHE_MAX_CHARS) return;
  const prev = sessionMarkdownCache.get(cacheKey);
  if (prev) {
    sessionMarkdownCacheChars = Math.max(0, sessionMarkdownCacheChars - prev.chars);
    sessionMarkdownCache.delete(cacheKey);
  }
  sessionMarkdownCache.set(cacheKey, { html, chars });
  sessionMarkdownCacheChars += chars;
  while (sessionMarkdownCache.size > SESSION_MARKDOWN_CACHE_MAX || sessionMarkdownCacheChars > SESSION_MARKDOWN_CACHE_MAX_CHARS) {
    const oldestKey = sessionMarkdownCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = sessionMarkdownCache.get(oldestKey);
    if (oldest) sessionMarkdownCacheChars = Math.max(0, sessionMarkdownCacheChars - oldest.chars);
    sessionMarkdownCache.delete(oldestKey);
  }
}

let cachedPurifierWin: Window | undefined;
let cachedPurifier: typeof DOMPurify = DOMPurify;
function activePurifier(): typeof DOMPurify {
  const win = typeof window !== 'undefined' ? window : undefined;
  if (win && win !== cachedPurifierWin) {
    cachedPurifierWin = win;
    // DOMPurify default export 既是单例又是工厂函数 createDOMPurify(window)：跨 JSDOM 实例时重绑当前 window，浏览器单窗口只执行一次
    const factory = DOMPurify as unknown as ((w: Window) => typeof DOMPurify);
    cachedPurifier = typeof factory === 'function' ? factory(win) : DOMPurify;
  }
  return cachedPurifier;
}

function renderSingleMarkdownBlockFragment(
  text: string,
  baseDir: string | undefined,
): { fragment: DocumentFragment; hasImages: boolean } {
  const rawHtml = replyMarkdown.parse(text, { async: false });
  const doc = document;
  const purifier = activePurifier();
  const baseCfg = {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['video', 'audio', 'iframe', 'style', 'form', 'input', 'button'],
    ALLOWED_URI_REGEXP: SESSION_MD_URI_REGEXP,
  };
  const sanitized = purifier.sanitize(rawHtml, {
    ...baseCfg,
    RETURN_DOM_FRAGMENT: true,
  }) as unknown;
  let fragment: DocumentFragment;
  if (typeof sanitized === 'object' && sanitized !== null && 'nodeType' in sanitized && (sanitized as Node).ownerDocument === doc) {
    fragment = sanitized as DocumentFragment;
  } else {
    const tpl = doc.createElement('template');
    tpl.innerHTML = typeof sanitized === 'string' ? sanitized : String(purifier.sanitize(rawHtml, baseCfg));
    fragment = tpl.content;
  }
  const resolve = (ref: FileRef): FileRef => baseDir ? { ...ref, path: resolveRelativePath(baseDir, ref.path) } : ref;
  if (MD_TAG_A_RE.test(rawHtml)) {
    for (const link of fragment.querySelectorAll('a')) {
      const href = link.getAttribute('href') ?? '';
      const target = classifyHref(href);
      link.removeAttribute('target'); link.rel = 'noopener noreferrer';
      if (target.kind === 'web') {
        const linkText = link.textContent ?? '';
        const [url, tail] = splitUrlTail(linkText);
        const fixed = tail && /^https?:\/\//i.test(linkText) ? classifyHref(url) : target;
        if (fixed.kind === 'web' && fixed !== target) { link.textContent = url; link.after(tail); }
        const final = fixed.kind === 'web' ? fixed : target;
        link.setAttribute('href', final.url); link.dataset.linkKind = 'web'; link.title = final.url;
      }
      else if (target.kind === 'file') markFileLink(link, resolve(target));
      else if (!href.startsWith('#')) link.removeAttribute('href');
    }
  }
  if (MD_TAG_CODE_RE.test(rawHtml)) {
    for (const code of fragment.querySelectorAll('code')) {
      const value = code.textContent ?? '';
      if (code.closest('pre, a') || !looksLikeFilePath(value)) continue;
      const link = document.createElement('a');
      link.setAttribute('href', value.trim()); markFileLink(link, resolve(parseFileRef(value)!));
      code.replaceWith(link); link.append(code);
    }
  }
  if (MD_TAG_PRE_RE.test(rawHtml)) {
    for (const pre of fragment.querySelectorAll('pre')) wrapCodeBlock(pre);
  }
  let hasImages = false;
  if (MD_TAG_IMG_RE.test(rawHtml)) {
    for (const image of fragment.querySelectorAll('img')) {
      const src = image.getAttribute('src') ?? '';
      const alt = image.getAttribute('alt') ?? '';
      image.removeAttribute('srcset');
      if (!image.hasAttribute('data-md-image')) { image.replaceWith(document.createTextNode(alt)); continue; }
      image.removeAttribute('data-md-image');
      if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,]/i.test(src)) continue;
      const target = classifyHref(src);
      const parent = image.closest('a');
      if (target.kind === 'file') {
        const ref = resolve(target);
        image.removeAttribute('src'); image.dataset.fileImage = ref.path; image.loading = 'lazy';
        hasImages = true;
        if (!parent) {
          const link = document.createElement('a');
          link.setAttribute('href', src); markFileLink(link, ref, false); link.classList.add('session-file-image');
          image.replaceWith(link); link.append(image);
        }
      } else if (target.kind === 'web' && !parent) {
        const link = document.createElement('a');
        link.setAttribute('href', target.url); link.dataset.linkKind = 'web'; link.title = target.url; link.className = 'session-remote-image';
        link.textContent = `图片：${alt || new URL(target.url).host}`;
        image.replaceWith(link);
      } else image.replaceWith(document.createTextNode(alt));
    }
  }
  return { fragment, hasImages };
}

function renderSingleMarkdownBlock(text: string, baseDir: string | undefined, shouldCache: boolean): string {
  const cacheable = shouldCache && text.length <= SESSION_MARKDOWN_MAX_INPUT_CHARS;
  const cacheKey = cacheable ? `${baseDir ?? ''}\0${text}` : '';
  if (cacheable) {
    const hit = sessionMarkdownCache.get(cacheKey);
    if (hit !== undefined) {
      sessionMarkdownCache.delete(cacheKey);
      sessionMarkdownCache.set(cacheKey, hit);
      return hit.html;
    }
  }
  const { fragment } = renderSingleMarkdownBlockFragment(text, baseDir);
  const container = document.createElement('div');
  container.appendChild(fragment);
  const html = container.innerHTML;
  if (cacheable) putSessionMarkdownCache(cacheKey, html);
  return html;
}

interface StreamingMdState {
  completedSigs: string[];
  completedNodeCount: number;
  tailNodes: Node[];
}
const streamingMdStates = new WeakMap<HTMLElement, StreamingMdState>();

/**
 * 块级 DOM 原地增量修补流式 Markdown：
 * - 已完成的顶层前序块 DOM 节点零改动（保留文本选区、免除全量 HTML 重解析与销毁）；
 * - 仅移除末尾活跃块节点，并直接挂载由 DOMPurify 返回的 DocumentFragment（零 innerHTML 往返）；
 * - 返回是否引入了需要补拉的 worktree 图片，避免每次流式增量扫描整段树。
 */
function patchStreamingMarkdownDom(container: HTMLElement, text: string, streaming = true): boolean {
  if (typeof document === 'undefined') {
    container.innerHTML = `<p>${esc(text)}</p>`;
    return false;
  }
  const blocks = splitMarkdownBlocks(text);
  const prev = streamingMdStates.get(container);
  if (blocks && blocks.length > 1) {
    const lastIdx = blocks.length - 1;
    const completedCount = lastIdx;
    // 验证容器子节点数与缓存一致（防止外部直接覆写 innerHTML）
    const totalExpected = prev ? prev.completedNodeCount + prev.tailNodes.length : -1;
    const canIncrement = Boolean(
      prev
      && container.childNodes.length === totalExpected
      && prev.completedSigs.length <= completedCount
      && prev.completedSigs.every((sig, i) => sig === contentSignature(blocks[i])),
    );
    if (canIncrement && prev) {
      for (let i = 0; i < prev.tailNodes.length; i++) {
        const node = prev.tailNodes[i];
        if (node.parentNode === container) container.removeChild(node);
      }
      let hasImages = false;
      let nextCompletedNodeCount = prev.completedNodeCount;
      const nextCompletedSigs = prev.completedSigs.slice();
      const doc = container.ownerDocument;
      for (let i = prev.completedSigs.length; i < completedCount; i++) {
        const block = blocks[i];
        const html = renderSingleMarkdownBlock(block, undefined, true);
        if (html.includes('data-file-image')) hasImages = true;
        const tpl = doc.createElement('template');
        tpl.innerHTML = html;
        const added = tpl.content.childNodes.length;
        container.appendChild(tpl.content);
        nextCompletedNodeCount += added;
        nextCompletedSigs.push(contentSignature(block));
      }
      const tailRes = renderSingleMarkdownBlockFragment(blocks[lastIdx], undefined);
      if (tailRes.hasImages) hasImages = true;
      const tailNodes = [...tailRes.fragment.childNodes];
      container.appendChild(tailRes.fragment);
      streamingMdStates.set(container, {
        completedSigs: nextCompletedSigs,
        completedNodeCount: nextCompletedNodeCount,
        tailNodes,
      });
      return hasImages;
    }

    // 首次进入多块流式或结构发生回退：构建并记录稳定前序块边界
    const doc = container.ownerDocument;
    const allFrag = doc.createDocumentFragment();
    let completedNodeCount = 0;
    const completedSigs: string[] = [];
    let hasImages = false;
    for (let i = 0; i < completedCount; i++) {
      const block = blocks[i];
      const html = renderSingleMarkdownBlock(block, undefined, true);
      if (html.includes('data-file-image')) hasImages = true;
      const tpl = doc.createElement('template');
      tpl.innerHTML = html;
      completedNodeCount += tpl.content.childNodes.length;
      allFrag.appendChild(tpl.content);
      completedSigs.push(contentSignature(block));
    }
    const tailRes = renderSingleMarkdownBlockFragment(blocks[lastIdx], undefined);
    if (tailRes.hasImages) hasImages = true;
    const tailNodes = [...tailRes.fragment.childNodes];
    allFrag.appendChild(tailRes.fragment);
    container.replaceChildren(allFrag);
    streamingMdStates.set(container, { completedSigs, completedNodeCount, tailNodes });
    return hasImages;
  }

  // 单块文档：直接以 DocumentFragment 替换，省去 innerHTML 序列化与二次解析
  if (streaming) {
    const res = renderSingleMarkdownBlockFragment(text, undefined);
    const tailNodes = [...res.fragment.childNodes];
    container.replaceChildren(res.fragment);
    streamingMdStates.set(container, { completedSigs: [], completedNodeCount: 0, tailNodes });
    return res.hasImages;
  }
  streamingMdStates.delete(container);
  const html = sessionMarkdown(text);
  container.innerHTML = html;
  return html.includes('data-file-image');
}

/**
 * Agent 回复的 Markdown：网页链接交给系统浏览器；相对 / 绝对路径的链接与像文件路径的行内代码变成文件链接；
 * 图片只显示 Markdown 语法写的：worktree 里的经核心读取后以 blob: 预览，内嵌的 data:image 原样显示，远程图片不加载、改成链接；
 * 回复里原样写的 HTML <img> 只留下替代文字。
 * `baseDir` 是 Markdown 文件自身所在目录（在文件查看框里渲染 .md 时），相对链接按它解析。
 */
export function sessionMarkdown(text: string, baseDir?: string, opts?: { cache?: boolean }): string {
  const allowFullCache = opts?.cache !== false;
  const cacheable = allowFullCache && text.length <= SESSION_MARKDOWN_MAX_INPUT_CHARS;
  const cacheKey = cacheable ? `${baseDir ?? ''}\0${text}` : '';
  if (cacheable) {
    const hit = sessionMarkdownCache.get(cacheKey);
    if (hit !== undefined) {
      sessionMarkdownCache.delete(cacheKey);
      sessionMarkdownCache.set(cacheKey, hit);
      return hit.html;
    }
  }
  const blocks = splitMarkdownBlocks(text);
  if (blocks) {
    const parts: string[] = new Array(blocks.length);
    const lastIdx = blocks.length - 1;
    for (let i = 0; i < lastIdx; i++) {
      parts[i] = renderSingleMarkdownBlock(blocks[i], baseDir, true);
    }
    parts[lastIdx] = renderSingleMarkdownBlock(blocks[lastIdx], baseDir, allowFullCache);
    const html = parts.join('');
    if (cacheable) putSessionMarkdownCache(cacheKey, html);
    return html;
  }
  return renderSingleMarkdownBlock(text, baseDir, allowFullCache);
}

export const TOOL_OUTPUT_PREVIEW_LENGTH = 12_000;
export const SESSION_ROUNDS_PER_PAGE = 10;
const DIFF_PREVIEW_LENGTH = 120_000;

const FAST_HASH_CACHE_MAX = 1024;
const FAST_HASH_CACHE_MAX_LEN = 512_000;
const fastStringHashCache = new Map<string, string>();

function fastStringHash(value: string): string {
  const cacheable = value.length > 64 && value.length <= FAST_HASH_CACHE_MAX_LEN;
  if (cacheable) {
    const hit = fastStringHashCache.get(value);
    if (hit !== undefined) return hit;
  }
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 = (Math.imul(h2, 33) ^ ch) >>> 0;
  }
  const digest = `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
  if (cacheable) {
    if (fastStringHashCache.size >= FAST_HASH_CACHE_MAX) {
      const oldest = fastStringHashCache.keys().next().value;
      if (oldest !== undefined) fastStringHashCache.delete(oldest);
    }
    fastStringHashCache.set(value, digest);
  }
  return digest;
}

function contentSignature(value: string | undefined): string {
  if (value === undefined) return '-';
  if (value.length <= 64) return `${value.length}:${value}`;
  return `${value.length}:${fastStringHash(value)}`;
}

function structuredSignature(value: unknown, depth = 0): string {
  if (typeof value === 'string') return `string:${contentSignature(value)}`;
  if (value === undefined) return 'object:0{}';
  if (value === null) return 'null';
  if (typeof value !== 'object') return `${typeof value}:${String(value)}`;
  if (depth >= 5) return Array.isArray(value) ? `array:${value.length}` : `object:${Object.keys(value).length}`;
  if (Array.isArray(value)) {
    const sample = value.length <= 6 ? Array.from({ length: value.length }, (_, index) => index)
      : [0, 1, 2, value.length - 3, value.length - 2, value.length - 1];
    return `array:${value.length}[${sample.map(index => `${index}:${structuredSignature(value[index], depth + 1)}`).join('|')}]`;
  }
  const keys = Object.keys(value);
  const sample = keys.length <= 6 ? keys : [...keys.slice(0, 3), ...keys.slice(-3)];
  return `object:${keys.length}{${sample.map(key => `${key}:${structuredSignature((value as Record<string, unknown>)[key], depth + 1)}`).join('|')}}`;
}

export function sessionLogKey(
  rounds: SessionRound[],
  pendingInputs: SessionInput[],
  expandedOutputs: ReadonlySet<string>,
  systemEvents: readonly SessionSystemEvent[] = [],
  uiState?: {
    dismissedSystemEvents?: ReadonlySet<string>;
    expandedUserMsgs?: ReadonlySet<string>;
    expandedDiffCards?: ReadonlySet<number>;
    showAllDiffCards?: ReadonlySet<number>;
    expandedGoalContRounds?: ReadonlySet<number>;
  },
): string {
  const roundStates = rounds.map(round => [
    round.number, round.state, round.durationMs, round.outputTokens, round.outputDurationMs, round.lastRequestOutputTokens, round.lastRequestDurationMs, round.thinkingTokens, round.source, round.goalContinuation, round.goalContinuationIndex,
    round.inputs.map(input => [input.seq, input.at, input.delivered, contentSignature(input.text), input.attachments?.map(item => item.id), input.skills?.map(item => item.name)]),
    round.steps.map(step => [step.kind, step.id, step.name, step.status,
      contentSignature(step.text), structuredSignature(step.input), contentSignature(step.output)]),
    contentSignature(round.conclusion),
    round.diff ? [round.diff.attempt, round.diff.index, round.diff.files, round.diff.additions, round.diff.deletions, round.diff.error, round.diff.fileList?.length ?? 0] : undefined,
    round.intervention && [round.intervention.id, round.intervention.category, round.intervention.subtype, contentSignature(round.intervention.reason)],
    round.error && [round.error.kind, round.error.summary, round.error.detail, round.error.retryable, round.error.hadSideEffects, round.error.retrySource?.attempt, round.error.retrySource?.seq, round.error.retrySource?.kind, round.error.retrySource?.inputId, round.error.accountId, round.error.accountLabel],
    round.agent?.id, round.handoff?.at,
  ]);
  const pending = pendingInputs.map(input => [input.seq, input.at, input.delivered, contentSignature(input.text), input.attachments?.map(item => item.id), input.skills?.map(item => item.name), (input as SessionInput & { failedError?: string }).failedError]);
  const events = systemEvents.map(ev => [ev.id, ev.seq, ev.afterRound, ev.command, ev.status, contentSignature(ev.summary), contentSignature(ev.detail)]);
  const extra = uiState ? [
    [...(uiState.dismissedSystemEvents ?? [])].sort(),
    [...(uiState.expandedUserMsgs ?? [])].sort(),
    [...(uiState.expandedDiffCards ?? [])].sort((a, b) => a - b),
    [...(uiState.showAllDiffCards ?? [])].sort((a, b) => a - b),
    [...(uiState.expandedGoalContRounds ?? [])].sort((a, b) => a - b),
  ] : undefined;
  return JSON.stringify(extra ? [roundStates, pending, [...expandedOutputs].sort(), events, extra] : [roundStates, pending, [...expandedOutputs].sort(), events]);
}

export function visibleSessionRounds(rounds: SessionRound[], limit: number): SessionRound[] {
  return rounds.slice(-Math.max(1, limit));
}

/**
 * 已归档抽屉与 ⌘K 的搜索：呼号、标题、执行 Agent 的名字，多项目时再加项目名与项目 id。
 * @param projectName 会话所属项目的名字；单项目时不传
 */
export function sessionMatchesQuery(item: CockpitItem, agentName: string, query: string, projectName?: string): boolean {
  if (!query.trim()) return true;
  const project = projectName ? ` ${projectName} ${item.workItem.projectId}` : '';
  return `${callsign(item.workItem.id)} ${item.workItem.title} ${agentName}${project}`.toLowerCase().includes(query.trim().toLowerCase());
}

function sessionToolContentHtml(step: SessionStep, expandedOutputs: ReadonlySet<string>, worktree?: string): string {
  const output = step.output;
  const outputIsLong = output !== undefined && output.length > TOOL_OUTPUT_PREVIEW_LENGTH;
  const outputExpanded = outputIsLong && expandedOutputs.has(step.id);
  const outputText = output === undefined ? '' : outputExpanded ? output : output.slice(0, TOOL_OUTPUT_PREVIEW_LENGTH);
  const outputHtml = output === undefined ? '<p class="setup-note">等待工具结果…</p>' : `<h3>输出</h3><div data-session-output="${esc(step.id)}"><pre><code>${esc(outputText)}</code></pre>${outputIsLong && !outputExpanded ? `<button class="btn-line session-output-expand" type="button" data-session-output-expand="${esc(step.id)}">显示全部</button>` : ''}</div>`;
  const files = stepFilePaths(step.input);
  const filesHtml = files.length ? `<div class="session-tool-files">${files.map(path => `<a href="${esc(path)}" class="session-file-link" data-link-kind="file" data-file-path="${esc(path)}" title="在 Armil 里查看">${esc(stripWorktreePrefix(path, worktree))}</a>`).join('')}</div>` : '';
  return `${filesHtml}<h3>输入</h3><pre><code>${esc(JSON.stringify(step.input ?? {}, null, 2))}</code></pre>${outputHtml}`;
}

const STEP_DETAIL_PREVIEW_LIMIT = 140;

function compactLine(value: unknown, limit = STEP_DETAIL_PREVIEW_LIMIT): string {
  const collapsed = String(value ?? '').replace(/\s+/g, ' ').trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

function stripWorktreePrefix(text: string, worktree?: string): string {
  if (!worktree) return text;
  const normalized = worktree.replace(/\/+$/, '');
  return text.replaceAll(`${normalized}/`, '').replaceAll(normalized, '.');
}

function compactStepDetail(step: SessionStep, worktree?: string): string {
  const raw = step.input?.command ?? step.input?.cmd ?? step.input?.file_path ?? step.input?.Path ?? step.input?.pattern ?? step.input?.query ?? '';
  return compactLine(stripWorktreePrefix(String(raw), worktree));
}

function stepStateLabel(step: SessionStep): string {
  return step.status === 'running' ? '进行中' : step.status === 'failed' ? '失败' : step.status === 'ok' ? '完成' : step.output !== undefined ? '已返回' : '状态未知';
}

function stepIconHtml(kind: SessionStep['kind']): string {
  if (kind === 'edit' || kind === 'command' || kind === 'read' || kind === 'search') return FLOW_ICONS[kind];
  if (kind === 'compact') return FLOW_ICONS.compact;
  return FLOW_ICONS.other;
}

function activityIconHtml(kind: ActivityIconKind): string {
  return FLOW_ICONS[kind];
}

function runningStepVerb(step: SessionStep): string {
  if (step.kind === 'command') return '正在运行';
  if (step.kind === 'read') return '正在读取';
  if (step.kind === 'search') return '正在搜索';
  if (step.kind === 'edit') return '正在编辑';
  return `正在执行 ${compactLine(step.name, 36)}`;
}

function singleStepVerb(step: SessionStep): string {
  if (step.kind === 'command') return step.status === 'failed' ? '运行失败' : '已运行';
  if (step.kind === 'read') return step.status === 'failed' ? '读取失败' : '已读取';
  if (step.kind === 'search') return step.status === 'failed' ? '搜索失败' : '已搜索';
  if (step.kind === 'edit') return step.status === 'failed' ? '编辑失败' : '已编辑';
  return compactLine(step.name, 48);
}

function renderProcessMarkdown(text: string, streaming = false): string {
  return typeof document === 'undefined' ? `<p>${esc(text)}</p>` : sessionMarkdown(text, undefined, streaming ? { cache: false } : undefined);
}

function stepContentKey(step: SessionStep, expandedOutputs: ReadonlySet<string>, worktree?: string): string {
  return JSON.stringify([
    structuredSignature(step.input),
    contentSignature(step.output),
    expandedOutputs.has(step.id),
    worktree ?? '',
  ]);
}

function stepSummaryKey(step: SessionStep, worktree?: string, child = false, runningTail = false): string {
  const detail = compactStepDetail(step, worktree);
  return JSON.stringify([step.kind, step.name, step.status, step.output !== undefined, detail, child, runningTail, worktree ?? '']);
}

function stepRenderKey(step: SessionStep, expandedOutputs: ReadonlySet<string>, worktree?: string, child = false, runningTail = false): string {
  return JSON.stringify([
    step.id, step.kind, step.name, step.status, child, runningTail,
    contentSignature(step.text),
    structuredSignature(step.input),
    contentSignature(step.output),
    expandedOutputs.has(step.id),
    worktree ?? '',
  ]);
}

function stepSummaryInnerHtml(step: SessionStep, worktree?: string, child = false): string {
  const detail = compactStepDetail(step, worktree);
  const name = compactLine(stripWorktreePrefix(step.name, worktree), 48);
  const verb = child ? (detail ? '' : name) : singleStepVerb(step);
  const showState = step.status === 'failed' || (step.status === undefined && step.output !== undefined);
  const stateHtml = showState ? `<span class="session-tool-state${step.status === 'failed' ? ' is-failed' : ''}">${stepStateLabel(step)}</span>` : '';
  const targetText = detail || (verb !== name ? name : '');
  return `<span class="session-flow-icon" aria-hidden="true">${stepIconHtml(step.kind)}</span>${verb ? `<span class="session-tool-verb">${esc(verb)}</span>` : ''}${targetText ? `<code class="session-tool-target">${esc(targetText)}</code>` : ''}${stateHtml}<span class="session-flow-chev" aria-hidden="true">${FLOW_ICONS.chevRight}</span>`;
}

function runningStepSummaryInnerHtml(step: SessionStep, worktree?: string): string {
  const detail = compactStepDetail(step, worktree) || compactLine(stripWorktreePrefix(step.name, worktree), 48);
  return `<span class="session-flow-icon is-spin" aria-hidden="true">${FLOW_ICONS.spinner}</span><span class="session-tool-verb">${esc(runningStepVerb(step))}</span><code class="session-tool-target">${esc(detail)}</code>`;
}

function stepHtml(step: SessionStep, expandedOutputs: ReadonlySet<string>, openSteps: ReadonlySet<string>, worktree?: string, child = false, blockKey?: string): string {
  if (step.kind === 'text') {
    const keyAttr = blockKey ? ` data-block-key="${esc(blockKey)}"` : '';
    return `<div class="session-process-text session-markdown"${keyAttr}>${renderProcessMarkdown(step.text ?? '')}</div>`;
  }
  const isOpen = openSteps.has(step.id);
  const content = isOpen ? sessionToolContentHtml(step, expandedOutputs, worktree) : '';
  const keyAttr = blockKey ? ` data-block-key="${esc(blockKey)}"` : '';
  return `<details class="session-tool${child ? ' is-child' : ''}${step.status === 'failed' ? ' is-failed' : ''}" data-step="${esc(step.id)}"${isOpen ? ' open data-rendered-open="true"' : ''}${keyAttr}><summary class="session-flow-row">${stepSummaryInnerHtml(step, worktree, child)}</summary>
    <div class="session-tool-content" data-session-tool-content${isOpen ? ' data-loaded="true"' : ''}>${content}</div></details>`;
}

function thinkingStatusLabel(thinkingTokens?: number): string {
  return thinkingTokens !== undefined && thinkingTokens > 0
    ? `正在思考（约 ${formatContextTokens(thinkingTokens)} tokens）…`
    : '';
}

function processBlockKey(block: ProcessBlock): string {
  if (block.kind === 'activity') return block.single ? `step:${block.steps[0].id}` : `group:${block.id}`;
  return `${block.kind}:${block.id}`;
}

function processBlockHtml(
  block: ProcessBlock,
  expandedOutputs: ReadonlySet<string>,
  openSteps: ReadonlySet<string>,
  openGroups: ReadonlySet<string>,
  closedImageGroups: ReadonlySet<string>,
  worktree?: string,
): string {
  const bKey = processBlockKey(block);
  if (block.kind === 'compact') {
    const icon = block.status === 'running' ? FLOW_ICONS.spinner : FLOW_ICONS.compact;
    return `<div class="session-flow-row session-flow-compact is-${block.status}" data-compact-step="${esc(block.id)}" data-block-key="${esc(bKey)}"><span class="session-flow-icon${block.status === 'running' ? ' is-spin' : ''}" aria-hidden="true">${icon}</span><span class="session-flow-label">${esc(block.label)}</span></div>`;
  }
  if (block.kind === 'goal_check') {
    const icon = block.status === 'running' ? FLOW_ICONS.spinner : GOAL_ICONS.goalSmall;
    const summaryText = block.detail ? `${block.label} · ${compactLine(block.detail, 120)}` : block.label;
    return `<div class="session-flow-row session-flow-goal-check is-${block.status}" data-goal-check-step="${esc(block.id)}" data-block-key="${esc(bKey)}" title="${esc(block.detail ?? block.label)}"><span class="session-flow-icon${block.status === 'running' ? ' is-spin' : ''}" aria-hidden="true">${icon}</span><span class="session-flow-label">${esc(summaryText)}</span></div>`;
  }
  if (block.kind === 'reasoning') {
    const running = block.status === 'running';
    const isOpen = running || openSteps.has(block.id);
    const preview = compactLine(block.text.split('\n').find(line => line.trim()) ?? block.text, 72);
    const label = running ? (preview ? `正在思考 · ${preview}` : '正在思考…') : (preview ? `思考 · ${preview}` : '思考过程');
    const icon = running ? FLOW_ICONS.spinner : FLOW_ICONS.reasoning;
    return `<details class="session-reasoning${running ? ' is-running' : ''}" data-reasoning-step="${esc(block.id)}" data-step="${esc(block.id)}"${isOpen ? ' open data-rendered-open="true"' : ''} data-block-key="${esc(bKey)}"><summary class="session-flow-row${running ? ' is-running' : ''}"><span class="session-flow-icon${running ? ' is-spin' : ''}" aria-hidden="true">${icon}</span><span class="session-flow-label">${esc(label)}</span><span class="session-flow-chev" aria-hidden="true">${FLOW_ICONS.chevRight}</span></summary><div class="session-reasoning-body">${renderProcessMarkdown(block.text)}</div></details>`;
  }
  if (block.kind === 'text') {
    return `<div class="session-process-text session-markdown" data-block-key="${esc(bKey)}">${renderProcessMarkdown(block.text)}</div>`;
  }
  if (block.kind === 'images') {
    const open = !closedImageGroups.has(block.id);
    return `<details class="session-image-group" data-image-group="${esc(block.id)}"${open ? ' open data-rendered-open="true"' : ''} data-block-key="${esc(bKey)}"><summary class="session-flow-row"><span class="session-flow-icon" aria-hidden="true">${FLOW_ICONS.image}</span><span class="session-flow-label">已查看 ${block.images.length} 张图像</span><span class="session-flow-chev" aria-hidden="true">${FLOW_ICONS.chevRight}</span></summary><div class="session-viewed-thumbs">${block.images.map(img => `<button type="button" class="session-viewed-thumb" data-file-image-zoom="${esc(img.path)}" data-viewed-image-path="${esc(img.path)}" title="${esc(img.path)}"><img data-file-image="${esc(img.path)}" data-viewed-fallback="true" alt="${esc(img.path)}"></button>`).join('')}</div></details>`;
  }
  if (block.kind === 'running') {
    const step = block.step;
    const isOpen = openSteps.has(step.id);
    const content = isOpen ? sessionToolContentHtml(step, expandedOutputs, worktree) : '';
    return `<details class="session-tool is-running-tail" data-step="${esc(step.id)}"${isOpen ? ' open data-rendered-open="true"' : ''} data-block-key="${esc(bKey)}"><summary class="session-flow-row is-running">${runningStepSummaryInnerHtml(step, worktree)}</summary><div class="session-tool-content" data-session-tool-content${isOpen ? ' data-loaded="true"' : ''}>${content}</div></details>`;
  }
  if (block.single) {
    return stepHtml(block.steps[0], expandedOutputs, openSteps, worktree, false, bKey);
  }
  const groupOpen = openGroups.has(block.id);
  return `<details class="session-activity-group" data-activity-group="${esc(block.id)}" data-read-group="${esc(block.id)}"${groupOpen ? ' open data-rendered-open="true"' : ''} data-block-key="${esc(bKey)}"><summary class="session-flow-row"><span class="session-flow-icon" aria-hidden="true">${activityIconHtml(block.icon)}</span><span class="session-flow-label">${esc(block.label)}</span><span class="session-flow-chev" aria-hidden="true">${FLOW_ICONS.chevRight}</span></summary><div class="session-tree-children">${block.steps.map(step => stepHtml(step, expandedOutputs, openSteps, worktree, true)).join('')}</div></details>`;
}

function renderUserMessageHtml(text: string, skills?: readonly SessionInputSkill[]): string {
  if (!skills?.length) return linkifyText(text);
  const byName = new Map(skills.map(skill => [skill.name.toLowerCase(), skill]));
  const re = /(^|\s)(\/([A-Za-z0-9_.:-]+))(?=\s|$|[，。！？、,;；:：)])/g;
  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const lead = match[1];
    const tokenName = match[3];
    const hit = byName.get(tokenName.toLowerCase());
    if (!hit) continue;
    const tokenStart = match.index + lead.length;
    if (tokenStart > lastIndex) out += linkifyText(text.slice(lastIndex, tokenStart));
    out += `<button type="button" class="session-skill-pill" data-open-skill-name="${esc(hit.name)}" title="在技能管理中查看 /${esc(hit.name)}">/${esc(hit.name)}</button>`;
    lastIndex = tokenStart + match[2].length;
  }
  if (lastIndex < text.length) out += linkifyText(text.slice(lastIndex));
  return out;
}

function isLongUserMessage(text: string): boolean {
  if (!text) return false;
  const lines = text.split('\n');
  if (lines.length > 8) return true;
  let visualLines = 0;
  for (const line of lines) {
    let units = 0;
    for (const ch of line) units += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    visualLines += Math.max(1, Math.ceil(units / 76));
    if (visualLines > 8) return true;
  }
  return false;
}

function sessionSystemEventsHtml(events: readonly DisplaySystemEvent[], openDetails: ReadonlySet<string> = new Set(), slot?: string): string {
  if (!events.length) return '';
  const slotAttr = slot !== undefined ? ` data-system-slot="${esc(slot)}"` : '';
  return `<div class="session-system-strip"${slotAttr}>${events.map(ev => {
    const staleClass = ev.stale ? ' is-stale' : '';
    if (ev.command === 'clear' && ev.status === 'ok') {
      return `<div class="session-system-event session-system-clear is-ok${staleClass}" data-system-event="${esc(ev.id)}" data-command="${esc(ev.command)}" role="separator"><span>上下文已清空</span></div>`;
    }
    if (ev.status === 'running') {
      return `<div class="session-system-event is-running" data-system-event="${esc(ev.id)}" data-command="${esc(ev.command)}"><div class="session-system-event-row"><span class="session-flow-icon is-spin" aria-hidden="true">${FLOW_ICONS.spinner}</span><span class="session-system-event-summary">${esc(ev.summary)}</span></div></div>`;
    }
    if (ev.status === 'failed') {
      const detailOpen = openDetails.has(ev.id);
      const dismissBtn = `<button type="button" class="session-system-dismiss" data-system-event-dismiss="${esc(ev.id)}" aria-label="忽略此提示" title="忽略">${FLOW_ICONS.close}</button>`;
      if (ev.detail) {
        return `<div class="session-system-event is-failed${staleClass}" data-system-event="${esc(ev.id)}" data-command="${esc(ev.command)}"><div class="session-system-event-head"><details class="session-system-event-detail" data-system-detail="${esc(ev.id)}"${detailOpen ? ' open' : ''}><summary class="session-system-event-row"><span class="session-flow-icon" aria-hidden="true">${FLOW_ICONS.compact}</span><span class="session-system-event-summary">${esc(ev.summary)}</span><span class="session-system-detail-cue">· 查看详情 ${FLOW_ICONS.chevRight}</span></summary><pre><code>${esc(ev.detail)}</code></pre></details>${dismissBtn}</div></div>`;
      }
      return `<div class="session-system-event is-failed${staleClass}" data-system-event="${esc(ev.id)}" data-command="${esc(ev.command)}"><div class="session-system-event-head"><div class="session-system-event-row"><span class="session-flow-icon" aria-hidden="true">${FLOW_ICONS.compact}</span><span class="session-system-event-summary">${esc(ev.summary)}</span></div>${dismissBtn}</div></div>`;
    }
    if (ev.detail) {
      const detailOpen = openDetails.has(ev.id);
      return `<div class="session-system-event is-ok${staleClass}" data-system-event="${esc(ev.id)}" data-command="${esc(ev.command)}"><details class="session-system-event-detail" data-system-detail="${esc(ev.id)}"${detailOpen ? ' open' : ''}><summary class="session-system-event-row"><span class="session-flow-icon" aria-hidden="true">${FLOW_ICONS.compact}</span><span class="session-system-event-summary">${esc(ev.summary)}</span><span class="session-flow-chev" aria-hidden="true">${FLOW_ICONS.chevRight}</span></summary><pre><code>${esc(ev.detail)}</code></pre></details></div>`;
    }
    return `<div class="session-system-event is-ok${staleClass}" data-system-event="${esc(ev.id)}" data-command="${esc(ev.command)}"><div class="session-system-event-row"><span class="session-flow-icon" aria-hidden="true">${FLOW_ICONS.compact}</span><span class="session-system-event-summary">${esc(ev.summary)}</span></div></div>`;
  }).join('')}</div>`;
}

function sessionRoundDiffHtml(
  round: SessionRound,
  isLatestRound: boolean,
  expandedDiffCards: ReadonlySet<number>,
  showAllDiffCards: ReadonlySet<number>,
): string {
  const diff = round.diff;
  if (!diff) return '';
  if (diff.error) return `<p class="setup-note session-diff-error">${esc(diff.error)}</p>`;
  if (!diff.files) return '';
  const files = diff.fileList ?? [];
  const hasList = files.length > 0;
  const cardExpanded = hasList && (isLatestRound || expandedDiffCards.has(round.number));
  const showAll = showAllDiffCards.has(round.number);
  const visible = showAll ? files : files.slice(0, 3);
  const hiddenCount = Math.max(0, files.length - visible.length);
  const truncatedCount = Math.max(0, diff.files - files.length);
  const collapsedClass = cardExpanded ? '' : ' is-collapsed';
  const toggleBtn = !isLatestRound && hasList
    ? `<button type="button" class="session-diff-toggle" data-diff-card-toggle="${round.number}" aria-expanded="${cardExpanded ? 'true' : 'false'}">${cardExpanded ? `收起 ${FLOW_ICONS.chevUp}` : `展开 ${FLOW_ICONS.chevRight}`}</button>`
    : '';
  const moreBtn = files.length > 3
    ? `<button type="button" class="session-diff-more" data-diff-card-more="${round.number}" aria-expanded="${showAll ? 'true' : 'false'}">${showAll ? `收起文件列表 ${FLOW_ICONS.chevUp}` : `再显示 ${hiddenCount} 个文件 ${FLOW_ICONS.chevDown}`}</button>`
    : '';
  const truncatedHint = truncatedCount > 0 && (showAll || files.length <= 3)
    ? `<button type="button" class="session-diff-more is-truncated" data-session-diff-round="${round.number}">还有 ${truncatedCount} 个文件未在此列出，点击「查看变更」浏览全部</button>`
    : '';
  const rowsHtml = cardExpanded
    ? `<div class="session-diff-card-rows">${visible.map(file => {
        const { dir, name } = splitDiffFilePath(file.path);
        const badge = diffFileStatusLabel(file.status);
        const nums = file.binary
          ? '<span class="session-diff-file-nums is-binary">二进制</span>'
          : `<span class="session-diff-file-nums n"><span class="is-add">+${file.additions}</span><span class="is-del">−${file.deletions}</span></span>`;
        return `<button type="button" class="session-diff-file-row" data-session-diff-round="${round.number}" data-session-diff-round-file="${esc(file.path)}" title="${esc(file.path)}"><span class="session-diff-file-path">${dir ? `<span class="session-diff-dir">${esc(dir)}</span>` : ''}<span class="session-diff-name">${esc(name)}</span>${badge ? `<span class="session-diff-badge">${esc(badge)}</span>` : ''}</span>${nums}</button>`;
      }).join('')}</div>${moreBtn}${truncatedHint}`
    : '';
  return `<section class="session-diff-card${collapsedClass}" data-diff-card="${round.number}" aria-label="本轮文件变更"><div class="session-diff-card-head"><span class="session-diff-card-icon" aria-hidden="true">${FLOW_ICONS.diff}</span><div class="session-diff-card-meta"><span class="session-diff-card-title">已编辑 ${diff.files} 个文件</span><span class="session-diff-stats n"><span class="is-add">+${diff.additions}</span><span class="is-del">−${diff.deletions}</span></span></div><div class="session-diff-card-actions">${toggleBtn}<button type="button" class="session-diff-open-btn" data-session-diff-round="${round.number}">查看变更</button></div></div>${rowsHtml}</section>`;
}

export interface SessionRoundsRenderOptions {
  openTurns?: ReadonlySet<string>;
  openGroups?: ReadonlySet<string>;
  closedImageGroups?: ReadonlySet<string>;
  openSystemDetails?: ReadonlySet<string>;
  dismissedSystemEvents?: ReadonlySet<string>;
  expandedUserMsgs?: ReadonlySet<string>;
  expandedDiffCards?: ReadonlySet<number>;
  showAllDiffCards?: ReadonlySet<number>;
  expandedGoalContRounds?: ReadonlySet<number>;
}

const interventionLabels: Record<InterventionCategory, string> = { called: '被叫', proactive: '主动', acceptance: '验收', handoff: '转交', escape: '逃生', auto_delegation: '自动协作' };
const interventionCategories: InterventionCategory[] = ['called', 'proactive', 'acceptance', 'handoff', 'escape'];

function goalContinuationLabel(_round: SessionRound): string {
  return '目标执行';
}

function mobileInputSourceTag(actor: string | undefined, deviceNames?: ReadonlyMap<string, string>): string {
  if (!actor || !actor.startsWith('mobile:')) return '';
  return `<span class="session-user-source" data-mobile-actor="${esc(actor)}">${esc(formatMobileActor(actor, deviceNames))}</span>`;
}

const SVG_FAULT_ALERT = '<svg viewBox="0 0 18 18" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="9" r="6.5"/><path d="M9 5.8v3.8M9 12.4h.01"/></svg>';

interface RoundFaultRenderContext {
  engine: string;
  canAct: boolean;
  altAccount?: { id: string; label: string };
}

function roundFaultAttrs(src: { attempt: number; seq: number; kind: 'inbox' | 'wakeup' | 'initial'; inputId?: string }, mode: 'retry' | 'continue'): string {
  return `data-round-retry data-retry-attempt="${src.attempt}" data-retry-seq="${src.seq}" data-retry-kind="${esc(src.kind)}"${src.inputId ? ` data-retry-input-id="${esc(src.inputId)}"` : ''} data-retry-mode="${mode}"`;
}

function isProviderRejection(kind?: string): boolean {
  return kind === 'client_not_allowed' || kind === 'model_unavailable' || kind === 'forbidden';
}

function roundFaultHtml(round: SessionRound, ctx?: RoundFaultRenderContext): string {
  const err = round.error;
  if (!err || err.kind === 'user_cancelled') {
    return round.state === 'interrupted' ? '<p class="session-interrupted">这一轮已中断，等你继续。</p>' : '';
  }
  if (round.state === 'running') return '';
  const kindCls = isProviderRejection(err.kind) ? 'is-provider' : err.kind === 'network' ? 'is-network' : err.kind === 'auth' ? 'is-auth' : err.kind === 'quota' ? 'is-quota' : 'is-fatal';
  const hasProgress = round.steps.length > 0 || Boolean(round.conclusion);
  const summaryBase = err.kind === 'auth' && err.accountLabel
    ? `账号「${err.accountLabel}」认证失败或凭据已失效`
    : err.kind === 'quota' && err.accountLabel
      ? `账号「${err.accountLabel}」触发限额`
      : err.summary;
  const summaryText = hasProgress && err.kind === 'network' ? `${summaryBase}，本轮未完成` : summaryBase;
  const src = err.retrySource;
  const canInPlaceRetry = Boolean(err.retryable && !err.hadSideEffects);
  const actions: string[] = [];
  if (ctx?.canAct) {
    if (err.kind === 'client_not_allowed' || err.kind === 'model_unavailable') {
      actions.push(`<button type="button" class="session-fault-btn is-primary" data-open-engines-view="${esc(ctx.engine)}">${err.kind === 'client_not_allowed' ? '检查渠道' : '检查模型'}</button>`);
    }
    if (src && !isProviderRejection(err.kind)) {
      if (canInPlaceRetry) {
        actions.push(`<button type="button" class="session-fault-btn is-primary" ${roundFaultAttrs(src, 'retry')}>${hasProgress ? '重试本轮' : '重试'}</button>`);
      } else {
        actions.push(`<button type="button" class="session-fault-btn is-primary" ${roundFaultAttrs(src, 'continue')}>继续执行</button>`);
      }
      if ((err.kind === 'auth' || err.kind === 'quota') && ctx.altAccount) {
        const switchMode = canInPlaceRetry ? 'retry' : 'continue';
        actions.push(`<button type="button" class="session-fault-btn is-primary" data-round-retry-switch="${esc(ctx.altAccount.id)}" data-retry-attempt="${src.attempt}" data-retry-seq="${src.seq}" data-retry-kind="${esc(src.kind)}"${src.inputId ? ` data-retry-input-id="${esc(src.inputId)}"` : ''} data-retry-mode="${switchMode}">切至「${esc(ctx.altAccount.label)}」并${canInPlaceRetry ? '重试' : '继续'}</button>`);
      }
    }
    if (err.kind === 'auth' || err.kind === 'quota') {
      actions.push(`<button type="button" class="session-fault-btn" data-open-engines-view="${esc(ctx.engine)}">${err.kind === 'auth' ? '检查账号' : '账号与限额'}</button>`);
    }
    if (!err.hadSideEffects && round.inputs.some(i => i.text)) {
      actions.push(`<button type="button" class="session-fault-btn is-quiet" data-round-edit-resend="${round.number}">放回输入框</button>`);
    }
  }
  const detailHtml = err.detail && err.detail !== summaryBase
    ? `<details class="session-fault-detail"><summary>详情</summary><code>${esc(err.detail)}</code></details>`
    : '';
  return `<div class="session-round-fault ${kindCls}" data-round-fault="${esc(err.kind)}" role="status">
    <div class="session-round-fault-main">
      <span class="session-round-fault-icon">${SVG_FAULT_ALERT}</span>
      <span class="session-round-fault-text">${esc(summaryText)}</span>
      ${actions.length ? `<span class="session-round-fault-actions">${actions.join('')}</span>` : ''}
    </div>
    ${detailHtml}
  </div>`;
}

function roundInputsHtml(round: SessionRound, expandedUserMsgs: ReadonlySet<string>, mobileDeviceNames?: ReadonlyMap<string, string>, faultCtx?: RoundFaultRenderContext): string {
  if (round.goalContinuation && !round.inputs.length) {
    return `<div class="session-goal-cont-head" data-goal-continuation="${round.goalContinuationIndex ?? round.number}"><span class="session-goal-cont-pill"><span class="session-goal-cont-icon" aria-hidden="true">${GOAL_ICONS.goalSmall}</span><span>${esc(goalContinuationLabel(round))}</span></span></div>`;
  }
  const showBubbleAlert = Boolean(
    round.state === 'interrupted'
    && round.error
    && round.error.kind !== 'user_cancelled'
    && !round.steps.length
    && !round.conclusion,
  );
  return round.inputs.map((input, idx) => {
    const msgKey = `${round.number}:${input.seq}`;
    if (isCollabCallbackText(input.text)) {
      const summary = parseCollabCallbackSummary(input.text);
      return collabCallbackInputHtml({
        msgKey,
        headline: summary.headline,
        rawText: input.text,
        expanded: expandedUserMsgs.has(msgKey),
      });
    }
    const isLong = isLongUserMessage(input.text);
    const isExpanded = expandedUserMsgs.has(msgKey);
    const sourceBadge = round.source === 'terminal'
      ? '<span class="session-user-source">终端</span>'
      : mobileInputSourceTag(input.actor, mobileDeviceNames);
    const alertBtn = showBubbleAlert && idx === round.inputs.length - 1
      ? (faultCtx?.canAct && round.error?.retryable && !isProviderRejection(round.error.kind) && round.error.retrySource
        ? `<button type="button" class="session-user-fault-dot is-${esc(round.error.kind)}" ${roundFaultAttrs(round.error.retrySource, 'retry')} aria-label="${esc(`${round.error.summary}，点击重试`)}" title="${esc(`${round.error.summary} · 点击重试`)}">${SVG_FAULT_ALERT}</button>`
        : `<span class="session-user-fault-dot is-${esc(round.error!.kind)}" aria-label="${esc(round.error!.summary)}" title="${esc(round.error!.summary)}">${SVG_FAULT_ALERT}</span>`)
      : '';
    return `<div class="session-user-row${alertBtn ? ' has-fault' : ''}" data-user-row="${esc(msgKey)}">${alertBtn}<div class="session-user${isLong && !isExpanded ? ' is-clamped' : ''}${alertBtn ? ' is-fault' : ''}" data-user-msg="${esc(msgKey)}">${sourceBadge}${input.text ? `<div class="session-user-body">${renderUserMessageHtml(input.text, input.skills)}</div>` : ''}${isLong ? `<button type="button" class="session-user-toggle" data-user-msg-toggle="${esc(msgKey)}" aria-expanded="${isExpanded ? 'true' : 'false'}">${isExpanded ? `收起 ${FLOW_ICONS.chevUp}` : `展开全部 ${FLOW_ICONS.chevDown}`}</button>` : ''}${inputAttachmentsHtml(input.attachments)}</div></div>`;
  }).join('');
}

function roundAnswerHtml(round: SessionRound, showSpeaker: boolean, roundSpeaker: string): string {
  if (round.error && isProviderRejection(round.error.kind)) {
    const message = `${round.error.summary}（${round.error.detail}）`;
    if (round.conclusion === message || round.conclusion === `Codex 拒绝执行：${message}`) return '';
  }
  return round.conclusion
    ? `<div class="session-answer">${showSpeaker ? `<p class="session-speaker">${esc(roundSpeaker)}</p>` : ''}<div class="session-markdown">${sessionMarkdown(round.conclusion)}</div>${round.intervention ? `<label class="session-intervention">介入 <select data-intervention-category="${round.intervention.id}" data-intervention-subtype="${esc(round.intervention.subtype)}" aria-label="本轮介入分类">${interventionCategories.map(category => `<option value="${category}"${category === round.intervention!.category ? ' selected' : ''}>${interventionLabels[category]}</option>`).join('')}</select></label>` : ''}</div>`
    : '';
}

function roundProcessHtml(
  round: SessionRound,
  processOpen: boolean,
  expandedOutputs: ReadonlySet<string>,
  openSteps: ReadonlySet<string>,
  openGroups: ReadonlySet<string>,
  closedImageGroups: ReadonlySet<string>,
  worktree?: string,
  runningStartMs?: number,
): string {
  const running = round.state === 'running';
  const blocks = buildProcessBlocks(round.steps, { running, worktree });
  const thinkingLabel = running ? thinkingStatusLabel(round.thinkingTokens) : '';
  const blocksHtml = blocks.map(block => processBlockHtml(block, expandedOutputs, openSteps, openGroups, closedImageGroups, worktree)).join('');
  const thinkingHtml = thinkingLabel
    ? `<div class="session-flow-row is-running session-thinking-row" data-block-key="__thinking__"><span class="session-flow-icon is-spin" aria-hidden="true">${FLOW_ICONS.spinner}</span><span class="session-flow-label">${esc(thinkingLabel)}</span></div>`
    : '';
  const emptyRunningHtml = running && !blocks.length && !thinkingLabel
    ? `<div class="session-flow-row is-running" data-block-key="__empty__"><span class="session-flow-icon is-spin" aria-hidden="true">${FLOW_ICONS.spinner}</span><span class="session-flow-label">正在准备这一轮…</span></div>`
    : '';
  const speed = roundTokenSpeed(round);
  const speedHtml = running
    ? `<span class="session-speed n" data-running-speed data-round-speed${speed ? ` title="${esc(speed.tooltip)}"` : ' hidden'}>${speed ? `· ${esc(speed.label)}` : ''}</span>`
    : speed
      ? `<span class="session-speed n" data-round-speed title="${esc(speed.tooltip)}">${round.durationMs !== undefined ? '· ' : ''}${esc(speed.label)}</span>`
      : '';
  const effectiveStartMs = runningStartMs ?? (round.inputs[0] ? Date.parse(round.inputs[0].at) : Number.NaN);
  const runningElapsedMs = Number.isFinite(effectiveStartMs) ? Math.max(0, Date.now() - effectiveStartMs) : 0;
  const showProcess = running || blocks.length > 0 || round.durationMs !== undefined || Boolean(speed);
  return showProcess
    ? `<details class="session-process" data-turn="${round.number}"${processOpen ? ' open data-rendered-open="true"' : ''}><summary class="${running ? 'is-running' : ''}">${running ? `<span>正在运行</span> <span class="n" data-running-clock>${sessionDuration(runningElapsedMs)}</span>${speedHtml}<span class="session-idle-cue" data-running-idle hidden></span>` : round.durationMs !== undefined ? `<span>用时</span> <span class="n">${sessionDuration(round.durationMs)}</span>${speedHtml}` : speed ? speedHtml : '<span>执行过程</span>'}${FLOW_ICONS.chevRight}</summary><div class="session-process-body">${blocksHtml}${thinkingHtml}${emptyRunningHtml || (!blocks.length && !thinkingLabel ? '<p class="setup-note" data-block-key="__no-tools__">这一轮没有工具调用记录。</p>' : '')}</div></details>`
    : '';
}

function roundArticleHtml(
  round: SessionRound,
  opts: {
    isLatestRound: boolean;
    showSpeaker: boolean;
    roundSpeaker: string;
    processOpen: boolean;
    expandedOutputs: ReadonlySet<string>;
    openSteps: ReadonlySet<string>;
    openGroups: ReadonlySet<string>;
    closedImageGroups: ReadonlySet<string>;
    expandedUserMsgs: ReadonlySet<string>;
    expandedDiffCards: ReadonlySet<number>;
    showAllDiffCards: ReadonlySet<number>;
    expandedGoalContRounds?: ReadonlySet<number>;
    worktree?: string;
    runningStartMs?: number;
    hideRoundDiff?: boolean;
    faultShownInHeader?: boolean;
    mobileDeviceNames?: ReadonlyMap<string, string>;
    faultCtx?: RoundFaultRenderContext;
  },
): string {
  const diffHtml = opts.hideRoundDiff ? '' : sessionRoundDiffHtml(round, opts.isLatestRound, opts.expandedDiffCards, opts.showAllDiffCards);
  const hasError = Boolean(round.error) || round.state === 'interrupted' || Boolean(round.diff?.error) || round.steps.some(step => step.status === 'failed');
  const canCollapseGoalCont = Boolean(round.goalContinuation && !opts.isLatestRound && round.state !== 'running' && !hasError);
  const goalContExpanded = !canCollapseGoalCont || Boolean(opts.expandedGoalContRounds?.has(round.number));
  if (canCollapseGoalCont && !goalContExpanded) {
    const summaryBits: string[] = [];
    if (round.durationMs !== undefined) summaryBits.push(`用时 ${sessionDuration(round.durationMs)}`);
    if (round.conclusion) summaryBits.push(compactLine(round.conclusion, 72));
    else if (round.steps.length) summaryBits.push(`${round.steps.length} 个步骤`);
    return `<article class="session-round is-goal-cont-collapsed" data-round="${round.number}" data-state="${round.state}" data-goal-cont-collapsed="true">
      <button type="button" class="session-goal-cont-toggle" data-goal-cont-toggle="${round.number}" aria-expanded="false">
        <span class="session-goal-cont-pill"><span class="session-goal-cont-icon" aria-hidden="true">${GOAL_ICONS.goalSmall}</span><span>${esc(goalContinuationLabel(round))}</span></span>
        ${summaryBits.length ? `<span class="session-goal-cont-preview">${esc(summaryBits.join(' · '))}</span>` : ''}
        <span class="session-goal-cont-cue">展开 ${FLOW_ICONS.chevRight}</span>
      </button>
      ${diffHtml}
    </article>`;
  }
  const collapseBtn = canCollapseGoalCont
    ? `<button type="button" class="session-goal-cont-collapse" data-goal-cont-toggle="${round.number}" aria-expanded="true">收起 ${FLOW_ICONS.chevUp}</button>`
    : '';
  const inputsHtml = round.goalContinuation && !round.inputs.length
    ? `<div class="session-goal-cont-head" data-goal-continuation="${round.goalContinuationIndex ?? round.number}"><span class="session-goal-cont-pill"><span class="session-goal-cont-icon" aria-hidden="true">${GOAL_ICONS.goalSmall}</span><span>${esc(goalContinuationLabel(round))}</span></span>${collapseBtn}</div>`
    : roundInputsHtml(round, opts.expandedUserMsgs, opts.mobileDeviceNames, opts.faultCtx);
  const processHtml = roundProcessHtml(round, opts.processOpen, opts.expandedOutputs, opts.openSteps, opts.openGroups, opts.closedImageGroups, opts.worktree, opts.runningStartMs);
  const answerHtml = roundAnswerHtml(round, opts.showSpeaker, opts.roundSpeaker);
  const faultHtml = opts.faultShownInHeader ? '' : roundFaultHtml(round, opts.faultCtx);
  return `<article class="session-round${round.goalContinuation ? ' is-goal-cont' : ''}" data-round="${round.number}" data-state="${round.state}">
      ${inputsHtml}
      ${processHtml}
      ${answerHtml}
      ${diffHtml}
      ${faultHtml}
    </article>`;
}

function htmlToElement(doc: Document, html: string): HTMLElement {
  const tpl = doc.createElement('template');
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild as HTMLElement;
}

function htmlToElements(doc: Document, html: string): HTMLElement[] {
  const tpl = doc.createElement('template');
  tpl.innerHTML = html;
  return [...tpl.content.children] as HTMLElement[];
}

function syncOrderedChildren(parent: HTMLElement, desired: HTMLElement[]): boolean {
  let mutated = false;
  const keep = new Set<Node>(desired);
  let node = parent.firstChild;
  while (node) {
    const next = node.nextSibling;
    if (!keep.has(node)) {
      parent.removeChild(node);
      mutated = true;
    }
    node = next;
  }
  let cursor = parent.firstElementChild;
  for (const el of desired) {
    if (cursor === el) {
      cursor = cursor.nextElementSibling;
    } else {
      parent.insertBefore(el, cursor);
      mutated = true;
    }
  }
  return mutated;
}

function roundInputsRenderKey(round: SessionRound, expandedUserMsgs: ReadonlySet<string>, mobileDeviceNames?: ReadonlyMap<string, string>): string {
  return JSON.stringify([
    round.number, round.source, round.goalContinuation, round.goalContinuationIndex,
    round.inputs.map(input => [
      input.seq, input.at, input.delivered,
      input.actor ? formatMobileActor(input.actor, mobileDeviceNames) : '',
      contentSignature(input.text),
      input.attachments?.map(item => item.id),
      input.skills?.map(item => item.name),
      expandedUserMsgs.has(`${round.number}:${input.seq}`),
    ]),
  ]);
}

function roundRenderKey(
  round: SessionRound,
  isLatestRound: boolean,
  showSpeaker: boolean,
  roundSpeaker: string,
  expandedOutputs: ReadonlySet<string>,
  expandedUserMsgs: ReadonlySet<string>,
  expandedDiffCards: ReadonlySet<number>,
  showAllDiffCards: ReadonlySet<number>,
  worktree?: string,
  expandedGoalContRounds?: ReadonlySet<number>,
  mobileDeviceNames?: ReadonlyMap<string, string>,
  faultCtxKey?: string,
): string {
  return JSON.stringify([
    round.number, round.state, round.durationMs, round.outputTokens, round.outputDurationMs, round.lastRequestOutputTokens, round.lastRequestDurationMs, round.thinkingTokens, round.source, round.goalContinuation, round.goalContinuationIndex,
    isLatestRound, showSpeaker, roundSpeaker, worktree ?? '', Boolean(expandedGoalContRounds?.has(round.number)), faultCtxKey ?? '',
    round.inputs.map(input => [
      input.seq, input.at, input.delivered,
      input.actor ? formatMobileActor(input.actor, mobileDeviceNames) : '',
      contentSignature(input.text),
      input.attachments?.map(item => item.id),
      input.skills?.map(item => item.name),
      expandedUserMsgs.has(`${round.number}:${input.seq}`),
    ]),
    round.steps.map(step => [
      step.kind, step.id, step.name, step.status,
      contentSignature(step.text),
      structuredSignature(step.input),
      contentSignature(step.output),
      expandedOutputs.has(step.id),
    ]),
    contentSignature(round.conclusion),
    round.diff ? [round.diff.attempt, round.diff.index, round.diff.files, round.diff.additions, round.diff.deletions, round.diff.error, round.diff.fileList?.length ?? 0, expandedDiffCards.has(round.number), showAllDiffCards.has(round.number)] : undefined,
    round.intervention && [round.intervention.id, round.intervention.category, round.intervention.subtype, contentSignature(round.intervention.reason)],
    round.error && [round.error.kind, round.error.summary, round.error.detail, round.error.retryable, round.error.hadSideEffects, round.error.retrySource?.attempt, round.error.retrySource?.seq, round.error.retrySource?.kind, round.error.retrySource?.inputId, round.error.accountId, round.error.accountLabel],
    round.agent?.id, round.handoff?.at,
  ]);
}

function systemStripRenderKey(events: readonly DisplaySystemEvent[]): string {
  return JSON.stringify(events.map(ev => [ev.id, ev.seq, ev.afterRound, ev.command, ev.status, ev.stale, contentSignature(ev.summary), contentSignature(ev.detail)]));
}

function findDirectChild(parent: HTMLElement, predicate: (el: HTMLElement) => boolean): HTMLElement | undefined {
  for (const child of parent.children) {
    if (predicate(child as HTMLElement)) return child as HTMLElement;
  }
  return undefined;
}

function stampStepElementKeys(
  stepEl: HTMLElement,
  step: SessionStep,
  expandedOutputs: ReadonlySet<string>,
  worktree: string | undefined,
  child: boolean,
  runningTail: boolean,
): void {
  stepEl.dataset.stepKey = stepRenderKey(step, expandedOutputs, worktree, child, runningTail);
  const sumEl = findDirectChild(stepEl, c => c.tagName === 'SUMMARY');
  if (sumEl) sumEl.dataset.summaryKey = stepSummaryKey(step, worktree, child, runningTail);
  const contentEl = findDirectChild(stepEl, c => c.hasAttribute('data-session-tool-content'));
  if (contentEl && contentEl.dataset.loaded === 'true') {
    contentEl.dataset.contentKey = stepContentKey(step, expandedOutputs, worktree);
  }
}

function patchToolStepElement(
  el: HTMLElement,
  step: SessionStep,
  expandedOutputs: ReadonlySet<string>,
  worktree: string | undefined,
  child: boolean,
  runningTail: boolean,
): boolean {
  const sKey = stepRenderKey(step, expandedOutputs, worktree, child, runningTail);
  if (el.dataset.stepKey === sKey) return false;
  el.dataset.stepKey = sKey;
  if (!runningTail) {
    el.classList.toggle('is-child', child);
    el.classList.toggle('is-failed', step.status === 'failed');
  }
  const summary = findDirectChild(el, c => c.tagName === 'SUMMARY');
  const nextSummaryKey = stepSummaryKey(step, worktree, child, runningTail);
  if (summary && summary.dataset.summaryKey !== nextSummaryKey) {
    summary.dataset.summaryKey = nextSummaryKey;
    summary.innerHTML = runningTail ? runningStepSummaryInnerHtml(step, worktree) : stepSummaryInnerHtml(step, worktree, child);
  }
  const content = findDirectChild(el, c => c.hasAttribute('data-session-tool-content'));
  if (content) {
    const nextContentKey = stepContentKey(step, expandedOutputs, worktree);
    if ((el as HTMLDetailsElement).open) {
      if (content.dataset.loaded !== 'true' || content.dataset.contentKey !== nextContentKey) {
        content.innerHTML = sessionToolContentHtml(step, expandedOutputs, worktree);
        content.dataset.loaded = 'true';
        content.dataset.contentKey = nextContentKey;
      }
    } else if (content.dataset.loaded === 'true' && content.dataset.contentKey !== nextContentKey) {
      content.innerHTML = '';
      delete content.dataset.loaded;
      delete content.dataset.contentKey;
    }
  }
  return true;
}

/**
 * @param agentName 本会话交接后每轮按 round.agent 显示说话的 Agent，并在交接后的第一轮上方画分隔；单 Agent 会话省略冗余抬头
 */
export function sessionRoundsHtml(
  rounds: SessionRound[],
  expandedOutputs: ReadonlySet<string> = new Set(),
  openSteps: ReadonlySet<string> = new Set(),
  speaker = 'Claude',
  worktree?: string,
  systemEvents: readonly SessionSystemEvent[] = [],
  agentName?: (agentId: string) => string,
  options: SessionRoundsRenderOptions = {},
): string {
  const lastRoundNumber = rounds.at(-1)?.number ?? 0;
  const normalizedEvents = normalizeSystemEvents(systemEvents, lastRoundNumber, options.dismissedSystemEvents);
  const hasOlder = (rounds[0]?.number ?? 1) > 1;
  const { byAfterRound, trailing: trailingEvents } = partitionSystemEvents(normalizedEvents, rounds, hasOlder);
  const distinctAgents = new Set(rounds.map(r => r.agent?.id).filter(Boolean));
  const showSpeaker = rounds.some(r => Boolean(r.handoff)) || distinctAgents.size > 1;
  const openGroups = options.openGroups ?? new Set<string>();
  const closedImageGroups = options.closedImageGroups ?? new Set<string>();
  const openSystemDetails = options.openSystemDetails ?? new Set<string>();
  const expandedUserMsgs = options.expandedUserMsgs ?? new Set<string>();
  const expandedDiffCards = options.expandedDiffCards ?? new Set<number>();
  const showAllDiffCards = options.showAllDiffCards ?? new Set<number>();
  const expandedGoalContRounds = options.expandedGoalContRounds ?? new Set<number>();

  const leadingHtml = sessionSystemEventsHtml(byAfterRound.get(0) ?? [], openSystemDetails, '0');
  const roundsHtml = rounds.map((round, roundIdx) => {
    const running = round.state === 'running';
    const isLatestRound = roundIdx === rounds.length - 1;
    const processOpen = options.openTurns ? options.openTurns.has(String(round.number)) : running;
    const afterHtml = sessionSystemEventsHtml(byAfterRound.get(round.number) ?? [], openSystemDetails, String(round.number));
    const roundSpeaker = round.agent && agentName ? agentName(round.agent.id) : speaker;
    const divider = round.handoff ? `<div class="session-handoff-divider" role="separator" data-handoff-divider="${round.number}"><span>${esc(handoffDividerText(round.handoff, round.number, agentName ?? (id => id)))}</span></div>` : '';
    const articleHtml = roundArticleHtml(round, {
      isLatestRound,
      showSpeaker,
      roundSpeaker,
      processOpen,
      expandedOutputs,
      openSteps,
      openGroups,
      closedImageGroups,
      expandedUserMsgs,
      expandedDiffCards,
      showAllDiffCards,
      expandedGoalContRounds,
      worktree,
    });
    return `${divider}${articleHtml}${afterHtml}`;
  }).join('');
  return `${leadingHtml}${roundsHtml}${sessionSystemEventsHtml(trailingEvents, openSystemDetails, 'trailing')}`;
}

const WORKTREE_BADGE_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><circle cx="5" cy="3.5" r="1.6" stroke="currentColor" stroke-width="1.35"/><circle cx="11" cy="5.5" r="1.6" stroke="currentColor" stroke-width="1.35"/><circle cx="5" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.35"/><path d="M5 5.1v5.8M11 7.1c0 2.1-1.3 3-6 3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>';
const WORKTREE_PIN_BADGE_ICON = '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" aria-hidden="true"><rect x="3.2" y="7" width="9.6" height="6.6" rx="1.4" stroke="currentColor" stroke-width="1.4"/><path d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

interface CockpitShellRefs {
  main: HTMLElement;
  connection: HTMLElement | null;
  notification: HTMLElement | null;
  today: HTMLElement | null;
  body: HTMLElement | null;
  nav: HTMLElement | null;
  content: HTMLElement | null;
  skillsHost: HTMLElement | null;
  enginesHost: HTMLElement | null;
  contextMenu: HTMLElement | null;
  projectMenu: HTMLElement | null;
  confirmDialog: HTMLDialogElement | null;
  navBtn: HTMLButtonElement | null;
  navTip: HTMLElement | null;
  skillsBtn: HTMLButtonElement | null;
  skillsBadge: HTMLElement | null;
  skillsTip: HTMLElement | null;
  enginesToggle: HTMLButtonElement | null;
  enginesBadge: HTMLElement | null;
  enginesTip: HTMLElement | null;
  themeToggle: HTMLButtonElement | null;
  themeIcon: HTMLElement | null;
  themeTip: HTMLElement | null;
  themeChecks: Record<'system' | 'light' | 'dark', HTMLElement | null>;
  themePanel: HTMLElement | null;
  coreToggle: HTMLButtonElement | null;
  coreBadge: HTMLElement | null;
  coreTip: HTMLElement | null;
  corePanel: HTMLElement | null;
  coreVersion: HTMLElement | null;
  restartCoreBtn: HTMLButtonElement | null;
  restartCoreMeta: HTMLElement | null;
  coreSyncBanner: HTMLElement | null;
}

interface CockpitSessionRefs {
  content: HTMLElement;
  workItemId: string;
  workspace: HTMLElement | null;
  head: HTMLElement;
  banners: HTMLElement | null;
  log: HTMLElement;
  scrollBottomBtn: HTMLButtonElement | null;
  composeWrap: HTMLElement;
  threshold: HTMLElement;
  approvals: HTMLElement;
  collabBar: HTMLElement | null;
  goalBar: HTMLElement | null;
  handoffPaletteHost: HTMLElement | null;
  switchStrip: HTMLElement;
  attachmentsSlot: HTMLElement | null;
  attachInput: HTMLInputElement | null;
  replyEditor: HTMLElement | null;
  input: HTMLTextAreaElement;
  composerAddWrap: HTMLElement;
  switchSlot: HTMLElement;
  collabSlot: HTMLElement | null;
  sessionGoalChip: HTMLElement | null;
  sessionSpeed: HTMLElement | null;
  contextSlot: HTMLElement;
  composeControls: HTMLElement;
  primaryBtn: HTMLButtonElement;
  composeFoot: HTMLElement | null;
  inputNote: HTMLElement;
  hints: HTMLElement;
  feedback: HTMLElement | null;
  diff: HTMLElement | null;
  workbenchHandle: HTMLElement | null;
  workbenchPane: HTMLElement | null;
  wbTabs: HTMLElement | null;
  wbMaxBtn: HTMLButtonElement | null;
  wbFileDrawer: HTMLElement | null;
  wbDelegationDrawer: HTMLElement | null;
  wbTreePane: HTMLElement | null;
  wbTreeToggleBtn: HTMLButtonElement | null;
}

/** 左侧会话列表宽度（可拖拽调整并持久化） */
const NAV_DEFAULT_WIDTH_PX = 300;
const NAV_MIN_WIDTH_PX = 200;
const NAV_MAX_WIDTH_PX = 480;
const NAV_MIN_CONTENT_PX = 420;
function clampNavWidthPx(px: number, bodyWidth?: number): number {
  const safe = Number.isFinite(px) ? Math.round(px) : NAV_DEFAULT_WIDTH_PX;
  const maxByBody = bodyWidth && bodyWidth > NAV_MIN_WIDTH_PX + NAV_MIN_CONTENT_PX
    ? Math.min(NAV_MAX_WIDTH_PX, Math.floor(bodyWidth - NAV_MIN_CONTENT_PX))
    : NAV_MAX_WIDTH_PX;
  return Math.max(NAV_MIN_WIDTH_PX, Math.min(maxByBody, safe));
}
function loadNavWidthPx(): number {
  return clampNavWidthPx(loadPreference<number>('cockpitNavWidthPx', NAV_DEFAULT_WIDTH_PX));
}
function saveNavWidthPx(px: number, bodyWidth?: number): number {
  const clamped = clampNavWidthPx(px, bodyWidth);
  savePreference('cockpitNavWidthPx', clamped);
  return clamped;
}

/** 仅按浅层结构读取单个轮次内已展开的步骤/分组/折叠图片组，避免全日志 querySelectorAll。 */
function collectRoundOpenState(article: HTMLElement | undefined): {
  openSteps: Set<string>;
  openGroups: Set<string>;
  closedImageGroups: Set<string>;
} {
  const openSteps = new Set<string>();
  const openGroups = new Set<string>();
  const closedImageGroups = new Set<string>();
  if (!article) return { openSteps, openGroups, closedImageGroups };
  const processEl = findDirectChild(article, el => el.classList.contains('session-process'));
  const body = processEl ? findDirectChild(processEl, el => el.classList.contains('session-process-body')) : undefined;
  if (!body) return { openSteps, openGroups, closedImageGroups };
  for (const child of body.children) {
    const el = child as HTMLElement;
    if (el.tagName !== 'DETAILS') continue;
    const det = el as HTMLDetailsElement;
    if (det.dataset.step !== undefined) {
      if (det.open) openSteps.add(det.dataset.step);
    } else if (det.dataset.activityGroup !== undefined) {
      if (det.open) openGroups.add(det.dataset.activityGroup);
      const childrenBox = findDirectChild(det, c => c.classList.contains('session-tree-children'));
      if (childrenBox) {
        for (const stepChild of childrenBox.children) {
          const sEl = stepChild as HTMLDetailsElement;
          if (sEl.tagName === 'DETAILS' && sEl.open && sEl.dataset.step !== undefined) {
            openSteps.add(sEl.dataset.step);
          }
        }
      }
    } else if (det.dataset.imageGroup !== undefined) {
      if (!det.open) closedImageGroups.add(det.dataset.imageGroup);
    }
  }
  return { openSteps, openGroups, closedImageGroups };
}

const LOADED_OLDER_ROUNDS_MAX_BYTES = 4 * 1024 * 1024;

function estimateClientRoundBytes(round: SessionRound): number {
  let total = 256;
  if (round.conclusion) total += round.conclusion.length * 2;
  for (const input of round.inputs) {
    total += 64 + (input.text?.length ?? 0) * 2;
  }
  for (const step of round.steps) {
    total += 128;
    if (step.text) total += step.text.length * 2;
    if (step.output) total += step.output.length * 2;
  }
  return total;
}

export class CockpitApp {
  private data?: CockpitSnapshot;
  private selected?: string;
  private live?: LiveBoard;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private runningClockTimer?: ReturnType<typeof setInterval>;
  private streamRenderRaf?: number;
  private shellRefs?: CockpitShellRefs;
  private sessionRefs?: CockpitSessionRefs;
  private lastProjectMenuHighlight = '';
  private lastNavSelectedId?: string;
  private lastFlashProjectId = '';
  private streamFastPatchWorkItemId?: string;
  private delegationRenderRaf?: number;
  private delegationRoundsCache?: { key: string; html: string };
  private hoverPrefetchTimer?: ReturnType<typeof setTimeout>;
  private hoverPrefetchTarget?: string;
  private readonly prefetchInFlight = new Set<string>();
  private scrollRaf?: number;
  private pendingScrollLog?: HTMLElement;
  private pendingScrollPopoverSync = false;
  /** 会话日志的滚动保持：跟随最新输出，或在用户往上翻时保持视口内容不动（见 session-log-scroll.ts） */
  private sessionScroll?: SessionLogScroll;
  /** 代码块复制按钮「已复制」提示的复原计时器（按钮被重绘移除后随 WeakMap 一起回收） */
  private readonly codeCopyTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();
  private resizeRaf?: number;
  private popoverRepositionRaf?: number;
  private popoverResizeObserver?: ResizeObserver;
  private observedPopoverComposer?: HTMLElement;
  /** 最近访问会话的离屏日志 DOM Fragment LRU（上限 6），切回会话零 HTML/Markdown 重解析瞬开 */
  private readonly sessionLogDomCache = new Map<string, { attempt: number; logKey: string; diffLinksDisabled: string; fragment: DocumentFragment }>();
  private sessionStreamAbort?: AbortController;
  private sessionStreamStageId?: string;
  private sessionStreamLive = false;
  private sessionStreamUnsupported = false;
  /** 上一次因增量对不上而重连会话流的时刻 */
  private sessionStreamResyncAt = 0;
  /** 核心以 404 / 409 拒绝开流的会话：不再为它们开流（其他会话照常） */
  private readonly goneStreamStages = new Set<string>();
  private sessionStreamSeq = 0;
  private readonly sessionLru = new SessionViewCache(20);
  private state: ConnectionState = { kind: 'connecting' };
  private readonly lifetime = new AbortController();
  private readonly drafts = new Map<string, string>();
  private composerComposing = false;
  private sessionTokenSyncKey = '';
  private optimisticSeq = 0;
  /** 已点击发送但尚未收到服务端回执/推送的乐观输入，按工作项 id 隔离 */
  private readonly optimisticInputs = new Map<string, Array<{
    localId: string;
    seq?: number;
    minServerSeq: number;
    text: string;
    at: string;
    attachments?: SessionAttachment[];
    rawAttachments?: ComposerAttachment[];
    attempt: number;
    failedError?: string;
  }>>();
  /** 乐观发送期间暂存的附件快照（发送成功释放预览 URL，失败时还原回输入框） */
  private readonly inflightTakenAttachments = new Set<ComposerAttachment[]>();
  private newGoal = '';
  private newGoalMode = false;
  private composerAddPopover: ComposerAddScope | null = null;
  private readonly sessionGoalArmed = new Set<string>();
  /** 按会话递增的草稿修订号：正文修改或目标预备态切换均递增，防止在途目标请求回包清理较新草稿或预备态 */
  private readonly sessionDraftRev = new Map<string, number>();
  private newAgent = '';
  private newPermissionMode: import('../types.js').PermissionMode = 'auto';
  private newModel = 'default';
  private newEffort = 'default';
  private newServiceTier = 'default';
  private newWorkspaceMode: WorkspaceMode = 'local';
  private newWorkspaceBaseRef = '';
  private hydratedWorkspaceProjectId = '';
  private newCustomModelOpen = false;
  private newCustomModelDraft = '';
  private archivedPageLimit = 20;
  private loadingMoreArchived = false;
  private sessionDetailSeq = 0;
  private headerCustomModel: { workItemId: string; open: boolean; draft: string } = { workItemId: '', open: false, draft: '' };
  private modelEffortPopover: 'new' | 'session' | null = null;
  private permissionPopover: 'new' | 'session' | null = null;
  private serviceTierPopover: 'new' | 'session' | null = null;
  private agentPopoverOpen = false;
  private agentSearchQuery = '';
  private handoffSearchQuery = '';
  private collaborationPresets: CollaborationPresetRecord[] = [];
  private collabPresetsLoaded = false;
  /**
   * 新建会话所选的项目；空或已不在列表里时用默认项目。
   * 启动时取上次新建会话的项目；从某个会话回到新建页时跟随那个会话的项目。
   */
  private newProjectId = loadPreference<string>('newSessionProject', '') || '';
  private projectPopoverOpen = false;
  private contextPopoverOpen = false;
  private sessionMoreMenuOpen = false;
  private sessionOverviewOpen = false;
  /** 关掉过的上下文阈值提示：「阶段:尝试:级别」，同一级别不再出现，升到 85% 时再提示一次 */
  private dismissedThresholds = new Set<string>();
  private effortFallbackNotice = '';
  private effortDrag: {
    scope: 'new' | 'session' | 'handoff';
    track: HTMLElement;
    levels: string[];
    pointerId: number;
    rect: DOMRect;
    startIdx: number;
    activeIdx: number;
    initialActive: string;
    rafId: number;
    pendingClientX: number;
    cleanup: () => void;
  } | null = null;
  private suppressNextClick = false;
  /** 模型与推理强度共用单调请求序号，以及按 stageId:attempt 隔离的在途乐观锁（防旧 SSE/轮询倒灌覆盖） */
  private configRequestSeq = 0;
  private readonly pendingConfigLocks = new Map<string, { seq: number; model?: SessionModelState; effort?: SessionEffortState; serviceTier?: SessionServiceTierState }>();
  private busy = false;
  private error = '';
  private loadError = '';
  private reading = false;
  private refreshAgain = false;
  private readonly refreshWaiters: Array<() => void> = [];
  private logKey = '';
  private formKey = '';
  private focusedQuestion = '';
  private diff?: LocalDiffResponse;
  private diffRound?: number;
  private diffExpanded = false;
  private diffTrigger?: HTMLElement;
  private diffRequest = 0;
  private handoffRequest?: { key: string; requestId: string };
  /** 交接准备态：已在交接台点击「写交接要求…」挂起、等待随输入框一起提交的目标（工作项 → 交接配置） */
  private readonly switchTargets = new Map<string, ArmedHandoff>();
  /** 方案 B 双栏安全三角交接台的展开状态 */
  private handoffPalette: {
    workItemId: string;
    mode: HandoffMode;
    agentId: string;
    modelChoice: string;
    effortChoice?: string;
    adaptNotice: string;
    customOpen: boolean;
    customDraft: string;
    customError: string;
  } | null = null;
  private handoffHoverTimer?: ReturnType<typeof setTimeout>;
  private handoffHoveredAgentId?: string;
  private handoffPointerTrail: Array<{ x: number; y: number }> = [];
  /** 交接请求的幂等键：网络失败后重试沿用同一个 requestId */
  private switchRequest?: { key: string; requestId: string };
  private escapeOptions = false;
  private readonly pendingTerminalEscapes = new Map<string, number>();
  private readonly openedTerminals = new Set<string>();
  private readonly terminalErrors = new Map<string, string>();
  private openingTerminal?: string;
  private readonly expandedOutputs = new Set<string>();
  private readonly visibleRoundCounts = new Map<string, number>();
  private readonly loadedOlderRounds = new Map<string, SessionRound[]>();
  private readonly summaryRounds = new Map<string, SessionRound[]>();
  private readonly historyLoading = new Set<string>();
  /** 轮次过程流展开/收起记忆（按 workItemId:round 隔离）：运行中主动查过内部步骤时结束不强行合上 */
  private readonly manualOpenTurns = new Set<string>();
  private readonly manualClosedTurns = new Set<string>();
  private readonly previouslyRunningTurns = new Set<string>();
  /** 超长用户输入展开态与改动卡片展开态（按会话 id 隔离） */
  private readonly expandedUserMsgs = new Map<string, Set<string>>();
  private readonly expandedDiffCards = new Map<string, Set<number>>();
  private readonly showAllDiffCards = new Map<string, Set<number>>();
  private readonly expandedGoalContRounds = new Map<string, Set<number>>();
  /** 目标模式停靠条界面态（按工作项 id 隔离） */
  private readonly goalExpanded = new Map<string, boolean>();
  private readonly goalEditing = new Map<string, GoalEditDraft>();
  private readonly goalBudgetDrafts = new Map<string, string>();
  private readonly goalConfirmAgyClear = new Set<string>();
  private readonly goalNotices = new Map<string, { message: string; error?: boolean }>();
  private readonly goalBusy = new Set<string>();
  /** 无 inputs[0] 的自主续跑轮首次观测到运行态的本地时间戳，避免计时器永远卡在 0s */
  private readonly runningRoundStartMs = new Map<string, number>();
  /** 用户手动忽略的系统事件（格式 `${workItemId}:${eventId}`，同步存为具名的界面偏好，见 credentials.ts） */
  private readonly dismissedSystemEvents: Set<string>;
  private endedQuery = '';
  private endedOpen = false;
  /** 折叠了的项目组；按核心地址存进界面偏好，重开偃师仍保持 */
  private readonly collapsedProjects = new Set<string>();
  /** 侧栏项目区的一行提示（添加结果、排序失败等）；几秒后自动消失 */
  private projectNotice?: { text: string; tone: 'info' | 'error' };
  private projectNoticeTimer?: ReturnType<typeof setTimeout>;
  /** 刚加入 / 已在列表中的项目：短暂高亮一下所在行 */
  private flashProjectId?: string;
  /** 正在拖拽的项目与插入位置；拖拽期间不重画侧栏，避免把被拖的元素换掉 */
  private projectDrag?: { id: string; overId?: string; placement?: 'before' | 'after' };
  /** 已乐观排好、还在等核心保存的项目顺序；期间轮询带回的旧顺序按它重排 */
  private pendingProjectOrder?: string[];
  /** 正在添加项目（原生选择器打开中或请求中），防止重复触发 */
  private addingProjects = false;
  /** 路径输入弹层的预检序号与防抖定时器 */
  private projectInspectSeq = 0;
  private projectInspectTimer?: ReturnType<typeof setTimeout>;
  private contextMenu: { workItemId: string; x: number; y: number } | null = null;
  private contextMenuKey = '';
  private projectMenu: { projectId: string; projectName: string; x: number; y: number } | null = null;
  private projectMenuKey = '';
  private confirmDialog:
    | null
    | { kind: 'archive-running'; item: CockpitItem }
    | { kind: 'delete'; item: CockpitItem; loading: boolean; preview?: SessionDeletePreview; previewError?: string; removeWorktree: boolean }
    | { kind: 'apply-conflict'; item: CockpitItem; files: string[]; message: string }
    | { kind: 'create-branch'; item: CockpitItem; name: string; error?: string }
    | { kind: 'discard-snapshot'; item: CockpitItem }
    | { kind: 'local-to-worktree'; item: CockpitItem; agentId: string; model: string; effort: string; includeLocalDirty: boolean; note: string; error?: string }
    | { kind: 'project-cleanup'; projectId: string; projectName: string; loading: boolean; items: WorktreeInventoryItem[]; selected: string[]; forceConfirm: boolean; error?: string; resultNotice?: string }
    /** 路径输入弹层：添加项目；带 relocate 时是给失联项目重新定位文件夹 */
    | { kind: 'project-add-path'; path: string; inspecting: boolean; result?: CockpitProjectInspectResult; error?: string; relocate?: { projectId: string; projectName: string } }
    | { kind: 'project-rename'; projectId: string; name: string; defaultName: string; error?: string }
    | { kind: 'project-settings'; projectId: string; setupCommand: string; cleanupCommand: string; accountPolicies: Record<CockpitEngineId, { mode: 'inherit' | 'pin' | 'allowlist'; allowedAccountIds: string[]; blockRelays: boolean }>; dirtyEngines: CockpitEngineId[]; error?: string }
    | { kind: 'project-remove'; projectId: string; projectName: string; loading: boolean; preview?: CockpitProjectRemoveResponse; choice: 'unload' | 'keep'; error?: string }
    | { kind: 'process-governance'; loading: boolean; busy: boolean; parkingId?: string; data?: ProcessInventoryResponse; error?: string; notice?: { message: string; error?: boolean }; policyDraft?: ProcessPolicyDraft }
    | { kind: 'mobile-pairing' }
    | {
        kind: 'workbench-unsaved';
        action: 'close-tab' | 'close-workbench' | 'leave-session';
        tabId?: string;
        files: string[];
        saving?: boolean;
        error?: string;
        promptDesc?: string;
        saveLabel?: string;
        discardChanges?: boolean;
        proceed?: () => void;
      } = null;
  private mobileSettingsCtrl?: MobileSettingsController;
  private mobileSettingsLoadSeq = 0;
  private mobileDeviceNames?: Map<string, string>;
  private mobileDeviceNamesPending = false;
  private confirmDialogKey = '';
  private confirmBackdropDown = false;
  private worktreeNotice?: { workItemId: string; text: string; global?: boolean };
  private deletePreviewSeq = 0;
  private projectCleanupSeq = 0;
  private processGovernanceSeq = 0;
  private railPopover: 'theme' | 'core' | null = null;
  private activeView: 'sessions' | 'skills' | 'engines' = 'sessions';
  private navCollapsed = false;
  private enginesRefreshing = false;
  private lastLazyEngineRefreshAt = 0;
  private currentTheme: 'system' | 'light' | 'dark' = savedTheme();
  private skillsCtrl?: SkillsController;
  private skillsCtrlLoading?: Promise<SkillsController>;
  private enginesCtrl?: EnginesAccountsController;
  private enginesCtrlLoading?: Promise<EnginesAccountsController>;
  private readonly slashCtrl: SlashController;
  /** 构造阶段带入的 initial 快照新鲜期，避免启动时重复 GET /api/v1/cockpit 形成瀑布请求 */
  private initialFreshUntil = 0;
  private skippedInitialLiveBoard = false;
  /** 最近一次轮询带回的技能目录版本键（旧核心不报告时为 undefined） */
  private skillCatalogKey?: string;
  private readonly notificationTracker: CockpitNotificationTracker;
  private notificationNotice = '';
  /** 各输入框待发送的附件：新建会话为 'new'，会话里为工作项 id */
  private readonly attachments: ComposerAttachments;
  /** 回放里图片附件的 blob: 预览地址（按附件 id 缓存，停止时释放） */
  private readonly attachmentPreviews = new Map<string, Promise<string>>();
  private imageViewerSeq = 0;
  /** 右侧分屏文件与改动工作台（NX-07 / NX-08）：多 Tab、拖拽分屏、CM6 宿主、文件树与轻编辑；切换会话后重置 */
  private workbench: WorkbenchState = createWorkbenchState();
  private workbenchWidthPct = WORKBENCH_DEFAULT_WIDTH_PCT;
  private navWidthPx = NAV_DEFAULT_WIDTH_PX;
  private navResizeCleanup?: () => void;
  private wbAutoSave = false;
  private wbTreeOpen = false;
  private wbDlgOutlineOpen = false;
  private wbTreeQuery = '';
  private wbTreeOnlyChanged = false;
  private wbTreeLoading = false;
  private wbTreeError = '';
  private wbTreeData?: WorktreeTreeResponse;
  private wbTreeRequest = 0;
  private wbTreeFilterTimer?: ReturnType<typeof setTimeout>;
  private readonly wbTreeCollapsedDirs = new Set<string>();
  private readonly wbAutoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly wbSavingPromises = new Map<string, Promise<boolean>>();
  private readonly wbFlashTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private wbHotReloadSig = '';
  private wbHotReloadRequest = 0;
  private navAutoCollapsedByWorkbench = false;
  private wbOpenMenuOpen = false;
  private availableExternalApps: ExternalFileApp[] = ['finder', 'default'];
  private externalAppsLoaded = false;
  private editorHost: FileEditorHostInstance | null = null;
  private editorHostKey = '';
  private diffHost: PatchDiffHostInstance | null = null;
  private diffHostKey = '';
  private fileDiffRequest = 0;
  private wbResizeCleanup?: () => void;
  /** 文件查看框：当前激活的文件 Tab（同步自 workbench）；切换会话后不再显示 */
  private file?: WorkbenchFileTab;
  private fileRequest = 0;
  private fileTrigger?: HTMLElement;
  /** CD-04：右侧分屏子会话透视的独立 SSE 增量流（仅当 WorkbenchDelegationTab 激活时开启，关闭或切会话自动 abort） */
  private childDelegationStreamAbort?: AbortController;
  private childDelegationStreamStageId?: string;
  private delegationRequest = 0;
  /** CD-05 / CD2-02：自主协作开关、生效范围、气泡、侧栏子任务折叠态与 409 活跃子任务行内确认 */
  private collabPanel?: CollaborationPanel;
  private readonly newCollabPolicies = new Map<string, SessionCollaborationPolicyInput>();
  private collabIntervention?: { id: string; selected?: string };
  private collabRequest?: { key: string; requestId: string };
  private readonly childMessageIds = new Map<string,{ text: string; id: string }>();
  private newCollabEnabled = false;
  private newCollabStrategy: CollaborationStrategy = 'auto';
  private newCollabStrategyScope: CollaborationStrategyScope = 'turn';
  private newCollabReturnAfterTurn?: CollaborationReturnTarget;
  private newCollabReviewers?: CollaborationReviewerSpec[];
  private newCollabAllowedAgentIds?: string[];
  private newCollabMaxPerChain = 6;
  private collabPopoverScope: 'new' | 'session' | null = null;
  private collabFocusedReviewerSlot: number | null = null;
  /** 自主协作策略 0ms 乐观更新：按 stage 隔离单调序号、版本、策略基线、乐观锁与串行增量合并队列 */
  private collabRequestSeq = 0;
  private readonly collabLatestSeq = new Map<string, number>();
  private readonly collabStageVersion = new Map<string, number>();
  private readonly lastConfirmedCollabPolicy = new Map<string, { hadCollab: boolean; policy?: SessionCollaborationPolicy; envReady?: boolean; pendingRestartNotice?: string }>();
  private readonly pendingCollabLocks = new Map<string, { seq: number; policy: SessionCollaborationPolicy }>();
  /** PATCH 确认后短暂保留 1500ms 宽限窗口，拦截早于 PATCH 序列化但晚到的旧 SSE 帧，防止策略瞬时回弹闪烁 */
  private readonly recentConfirmedCollab = new Map<string, { baseline?: SessionCollaborationPolicy; confirmed: SessionCollaborationPolicy; confirmedAt: number }>();
  private readonly collabPatchInFlight = new Set<string>();
  private readonly collabPatchQueued = new Map<string, { workItemId: string; seq: number; patch: StageCollaborationPatch }>();
  /** 在途 PATCH 期间若收到来自其他标签页的差异 collaborationOnly 事件，标记该 stage 在队列排空后做轻量单阶段对账 */
  private readonly collabNeedsReconcile = new Set<string>();
  /** 核心版本自省、顶栏非阻断提示条与一键平滑重启状态（CR-02 / CR-03） */
  private coreHealth?: HealthCapabilitiesResponse | null;
  private lastCoreHealthAt = 0;
  private coreHealthInFlight = false;
  private coreSyncDismissedKey = '';
  private legacyCollabFallbackHit = false;
  private coreRestarting = false;
  private coreRestartPhase: 'idle' | 'requesting' | 'fallback_launchd' | 'polling' = 'idle';
  private coreRestartInlineConfirm?: {
    runningSessions: CoreRestartRunningSession[];
    message: string;
  };
  private coreRestartBannerNotice?: {
    tone: 'ok' | 'warn' | 'error';
    message: string;
    command?: string;
    canRetry?: boolean;
  };
  private coreRestartNoticeTimer?: ReturnType<typeof setTimeout>;
  /** 已手动忽略的最新轮次「未触发兜底校验/双引擎复核」单行提示（key: workItemId:attempt:roundNumber） */
  private readonly dismissedMissedReviewRounds = new Set<string>();
  private readonly expandedSidebarChildren = new Set<string>();
  private readonly expandedDelegationConclusions = new Set<string>();
  private readonly childOpenSteps = new Set<string>();
  private readonly childOpenGroups = new Set<string>();
  private readonly childDrafts = new Map<string, string>();
  private pendingActiveDelegationsGuard?: {
    workItemId: string;
    actionLabel: string;
    activeDelegations: Array<{ id: string; title: string; targetAgentId: string; status: string }>;
    retry: () => Promise<void>;
  };
  /** worktree 里图片的 blob: 预览（按「阶段:尝试:路径」缓存；会话有新一轮或换了会话时释放，避免显示旧图） */
  private readonly fileImages = new Map<string, Promise<string>>();
  /** 当前 epoch 内已知读取失败的图片缓存键，避免流式刷新时反复重发 403/404 请求 */
  private readonly failedFileImages = new Set<string>();
  private fileImageEpoch = '';

  constructor(private readonly client: CoreClient, private readonly root: HTMLElement, private readonly onSignOut: (message?: string) => void,
    private readonly onFactory: (id?: string, settingsTab?: 'project') => void, initial?: CockpitSnapshot,
    private readonly terminal: SessionTerminal = desktopSessionTerminal(), notificationTracker?: CockpitNotificationTracker,
    private readonly timing: {
      pollIntervalMs?: number;
      reconcileIntervalMs?: number;
      minRetryMs?: number;
      maxRetryMs?: number;
      engineLazyRefreshMaxAgeMs?: number;
      engineLazyRefreshCooldownMs?: number;
      coreHealthIntervalMs?: number;
      coreRestartPollIntervalMs?: number;
      coreRestartTimeoutMs?: number;
      invokeLaunchdRestart?: () => Promise<string>;
      isTauriRuntime?: () => boolean;
      expectedCoreVersion?: ExpectedCoreVersion;
    } = {},
    private readonly opener: NativeOpener = desktopOpener(),
    private readonly editorHostFactory: FileEditorHostFactory = defaultFileEditorHostFactory()) {
    this.data = initial;
    if (initial) this.initialFreshUntil = Date.now() + 2500;
    this.workbenchWidthPct = loadWorkbenchWidthPct();
    this.navWidthPx = loadNavWidthPx();
    this.wbAutoSave = loadWorkbenchAutoSave();
    this.wbTreeOpen = loadWorkbenchTreeOpen();
    for (const id of CockpitApp.loadCollapsedProjects(client.baseUrl)) this.collapsedProjects.add(id);
    this.dismissedSystemEvents = CockpitApp.loadDismissedSystemEvents();
    this.attachments = new ComposerAttachments((file, name) => this.client.uploadAttachment(file, name), scope => this.renderComposerAttachments(scope));
    this.notificationTracker = notificationTracker ?? new CockpitNotificationTracker(client.baseUrl);
    if (initial) this.notificationTracker.seed(initial);
    this.slashCtrl = new SlashController({
      root: this.root,
      client: this.client,
      signal: this.lifetime.signal,
      isOnline: () => this.online,
      capabilities: scope => this.slashLiveCapabilities(scope),
      readDraft: scope => scope === 'new' ? this.newGoal : (this.current ? this.drafts.get(this.current.workItem.id) ?? '' : ''),
      writeDraft: (scope, value) => {
        if (scope === 'new') {
          this.newGoal = value;
          this.syncNewGoalControl();
        } else if (this.selected) {
          const prevArmed = this.current ? this.isSessionGoalArmed(this.current) : false;
          this.setSessionDraft(this.selected, value);
          const nextArmed = this.current ? this.isSessionGoalArmed(this.current) : false;
          if (this.current && prevArmed !== nextArmed) this.syncSessionComposerAddAndGoal(this.current);
        }
      },
      closeCompetingPopovers: () => this.closeCompetingPopovers(),
      selectModelFromSlash: (scope, value) => this.selectModel(scope, value, { fromSlash: true }),
      openCustomModel: scope => { void this.selectModel(scope, '__custom__'); },
      selectEffortFromSlash: (scope, level) => this.selectEffort(scope, level),
      selectPermissionModeFromSlash: (scope, mode) => {
        if (scope === 'new') {
          this.newPermissionMode = mode;
          this.syncNewPermissionControl();
        } else if (this.current && this.canEditSessionControls(this.current)) {
          const item = this.current;
          if (mode !== coercePermissionMode(item.session.permissionMode)) {
            void this.action(async () => {
              await this.client.setSessionPermissionMode(item.stage.id, item.stage.attempts, mode);
            });
          }
        }
      },
      runMaintenanceCommand: commandName => {
        const item = this.current;
        if (!item || typeof this.client.runStageCommand !== 'function') return;
        void this.action(async () => {
          await this.client.runStageCommand(item.stage.id, item.stage.attempts, commandName);
        });
      },
    });
    this.syncSkillCatalog(initial?.engines);
  }

  private ensureSkillsCtrl(): Promise<SkillsController> {
    if (this.skillsCtrl) return Promise.resolve(this.skillsCtrl);
    if (!this.skillsCtrlLoading) {
      this.skillsCtrlLoading = import('./skills-controller.js').then(({ SkillsController }) => {
        if (this.skillsCtrl) return this.skillsCtrl;
        const ctrl = new SkillsController({
          root: this.root,
          client: this.client,
          opener: this.opener,
          signal: this.lifetime.signal,
          refreshIcon: RAIL_ICONS.refresh,
          isOnline: () => this.online,
          isActiveView: () => this.activeView === 'skills',
          defaultProjectId: () => this.current?.workItem.projectId ?? this.newProject()?.id ?? this.data?.project?.id,
          renderMarkdown: md => sessionMarkdown(md),
          onInvalidateSlash: () => this.slashCtrl.clearCache(),
          onStateChanged: () => this.renderRailState(),
        });
        if (this.skillCatalogKey !== undefined) ctrl.syncCatalogVersion(this.skillCatalogKey);
        this.skillsCtrl = ctrl;
        return ctrl;
      }).finally(() => {
        this.skillsCtrlLoading = undefined;
      });
    }
    return this.skillsCtrlLoading;
  }

  private ensureEnginesCtrl(): Promise<EnginesAccountsController> {
    if (this.enginesCtrl) return Promise.resolve(this.enginesCtrl);
    if (!this.enginesCtrlLoading) {
      this.enginesCtrlLoading = import('./engines-accounts-controller.js').then(({ EnginesAccountsController }) => {
        if (this.enginesCtrl) return this.enginesCtrl;
        const ctrl = new EnginesAccountsController({
          host: () => this.getShellRefs()?.enginesHost ?? this.root.querySelector<HTMLElement>('[data-cockpit-engines-host]'),
          client: this.client,
          opener: this.opener,
          isOnline: () => this.online,
          onClose: () => {
            this.activeView = 'sessions';
            this.render();
          },
          onMutated: () => {
            void this.refresh();
          },
          onOpenSkills: engine => {
            this.openSkillsView(engine as SkillsViewTab);
          },
          onOpenProcesses: () => {
            this.openProcessGovernanceDialog();
          },
          getProcessSummary: () => this.computeProcessSummaryText(),
          getLiveEngineStatuses: () => this.data?.engines,
        });
        this.enginesCtrl = ctrl;
        return ctrl;
      }).finally(() => {
        this.enginesCtrlLoading = undefined;
      });
    }
    return this.enginesCtrlLoading;
  }

  /**
   * 轮询带回的技能目录版本变了：`/` 浮层目录标记过期（保留旧目录直到新目录取回），
   * 技能页开着就静默重拉、没开着等下次打开。旧核心不报告版本时什么都不做，保持原有行为。
   */
  private syncSkillCatalog(engines?: readonly CockpitEngineStatus[]): void {
    const key = skillCatalogVersionKey(engines);
    if (key === this.skillCatalogKey) return;
    const previous = this.skillCatalogKey;
    this.skillCatalogKey = key;
    if (previous !== undefined && key !== undefined) this.slashCtrl.markStale();
    this.skillsCtrl?.syncCatalogVersion(key);
  }

  async start(): Promise<void> {
    this.currentTheme = savedTheme();
    document.documentElement.dataset.theme = this.currentTheme;
    const coreHost = this.client.baseUrl.replace(/^https?:\/\//, '');
    this.root.innerHTML = `<main class="cockpit">
      <aside class="cockpit-rail" aria-label="全局工具栏">
        <div class="cockpit-rail-brand" title="Armil">${ARMIL_PLAN_CORE_ICON}</div>
        <div class="cockpit-rail-group">
          <div class="cockpit-rail-item">
            <button type="button" class="cockpit-rail-btn is-active" data-rail-toggle-nav aria-label="驾驶舱会话（点击可收起或展开列表）" aria-pressed="true">${RAIL_ICONS.chat}<span class="cockpit-rail-tip" data-rail-nav-tip>驾驶舱会话 · 收起列表</span></button>
          </div>
          <div class="cockpit-rail-item">
            <button type="button" class="cockpit-rail-btn" data-rail-engines aria-label="Agent 接入中心" aria-pressed="false">${RAIL_ICONS.engines}<span class="cockpit-rail-badge" data-rail-engines-badge aria-hidden="true"></span><span class="cockpit-rail-tip" data-rail-engines-tip>Agent 接入中心</span></button>
          </div>
          <div class="cockpit-rail-item">
            <button type="button" class="cockpit-rail-btn" data-rail-skills aria-label="技能管理" aria-pressed="false">${RAIL_ICONS.skills}<span class="cockpit-rail-badge" data-rail-skills-badge aria-hidden="true" hidden></span><span class="cockpit-rail-tip" data-rail-skills-tip>技能管理</span></button>
          </div>
          <div class="cockpit-rail-item">
            <button type="button" class="cockpit-rail-btn" data-factory aria-label="工厂大厅">${RAIL_ICONS.factory}<span class="cockpit-rail-tip">工厂大厅</span></button>
          </div>
        </div>
        <div class="cockpit-rail-spacer"></div>
        <div class="cockpit-rail-divider" aria-hidden="true"></div>
        <div class="cockpit-rail-group">
          <div class="cockpit-rail-item">
            <button type="button" class="cockpit-rail-btn" data-rail-popover-toggle="theme" aria-label="切换外观主题" aria-expanded="false"><span data-rail-theme-icon>${RAIL_ICONS.system}</span><span class="cockpit-rail-tip" data-rail-theme-tip>外观主题</span></button>
            <div class="cockpit-rail-popover cockpit-theme-popover" data-rail-popover="theme" role="dialog" aria-label="外观主题" hidden>
              <div class="cockpit-popover-title">外观主题</div>
              <button type="button" class="cockpit-menu-row" data-theme-choice="system"><span>跟随系统</span><span class="cockpit-menu-check" data-theme-check="system"></span></button>
              <button type="button" class="cockpit-menu-row" data-theme-choice="light"><span>白天图纸</span><span class="cockpit-menu-check" data-theme-check="light"></span></button>
              <button type="button" class="cockpit-menu-row" data-theme-choice="dark"><span>夜间炭灰</span><span class="cockpit-menu-check" data-theme-check="dark"></span></button>
              <select class="sr" aria-label="明暗" data-cockpit-theme><option value="system">跟随系统</option><option value="light">白天</option><option value="dark">夜间</option></select>
            </div>
          </div>
          <div class="cockpit-rail-item">
            <button type="button" class="cockpit-rail-btn" data-rail-popover-toggle="core" aria-label="核心连接与切换" aria-expanded="false">${RAIL_ICONS.core}<span class="cockpit-rail-badge" data-rail-core-badge aria-hidden="true"></span><span class="cockpit-rail-tip" data-rail-core-tip>核心连接</span></button>
            <div class="cockpit-rail-popover cockpit-core-popover" data-rail-popover="core" role="dialog" aria-label="核心连接" hidden>
              <div class="cockpit-core-meta">
                <span class="conn" data-cockpit-connection role="status">连接中…</span>
                <code class="cockpit-core-url">${esc(coreHost)}</code>
                <span class="cockpit-core-version" data-cockpit-core-version hidden></span>
                <span class="cockpit-today" data-cockpit-today aria-label="今日介入"></span>
                <span class="cockpit-notification-note" data-cockpit-notification role="status" hidden></span>
              </div>
              <div class="cockpit-popover-actions">
                <button type="button" class="cockpit-menu-row" data-open-mobile-pairing>配对手机…</button>
                <button type="button" class="cockpit-menu-row" data-open-process-governance>本机进程治理…</button>
                <button type="button" class="cockpit-menu-row" data-restart-core><span>重启核心</span><span class="cockpit-menu-meta" data-restart-core-meta></span></button>
                <button type="button" class="cockpit-menu-row" data-switch-core>切换核心</button>
                <button type="button" class="cockpit-menu-row is-danger" data-cockpit-disconnect>断开</button>
              </div>
            </div>
          </div>
        </div>
      </aside>
      <div class="cockpit-core-banner" data-core-sync-banner role="status" aria-live="polite" hidden></div>
      <div class="cockpit-body" data-cockpit-body style="--nav-w:${this.navWidthPx}px"><nav class="cockpit-nav" aria-label="会话" data-cockpit-nav></nav><div class="cockpit-nav-resize" data-nav-resize role="separator" aria-orientation="vertical" aria-label="调整会话列表宽度" tabindex="0" title="拖动调整宽度，双击恢复默认宽度"></div><section class="cockpit-content" aria-label="会话内容" data-cockpit-content></section><section class="cockpit-skills-host" aria-label="技能管理" data-cockpit-skills-host hidden></section><section class="cockpit-engines-host" aria-label="引擎与账号管理" data-cockpit-engines-host hidden></section></div>
      <div class="slash-popover" data-slash-popover role="listbox" aria-label="技能与命令" hidden></div>
      <div class="cockpit-context-menu" data-session-context-menu role="menu" aria-label="会话操作" hidden></div>
      <div class="cockpit-context-menu" data-project-menu role="menu" aria-label="项目操作" hidden></div>
      <dialog class="cockpit-confirm-dialog" data-session-confirm aria-label="确认操作"></dialog>
      <dialog class="attachment-viewer" aria-label="查看图片" data-attachment-viewer></dialog>
      <dialog class="palette" aria-label="跳转到会话" data-session-palette><input placeholder="按标题、编号或 Agent 跳转" aria-label="搜索会话"><div data-session-results></div></dialog></main>`;
    this.root.querySelector<HTMLSelectElement>('[data-cockpit-theme]')!.value = this.currentTheme;
    this.bind(); this.render();
    let lastLiveEvent: TaskEvent | undefined;
    let resolveInitialLive: (() => void) | undefined;
    const initialLiveSettled = this.data
      ? new Promise<void>(resolve => {
          resolveInitialLive = resolve;
          this.lifetime.signal.addEventListener('abort', () => resolve(), { once: true });
        })
      : undefined;
    this.live = new LiveBoard(this.client, {
      onEvent: event => { lastLiveEvent = event; },
      onBoard: () => {
        const ev = lastLiveEvent;
        lastLiveEvent = undefined;
        // 首次连接 LiveBoard 拉取 /snapshot 后会触发一次无事件的 onBoard；若构造时已有新鲜 initial 快照或 start() 正在拉首帧则跳过这次重复的 /api/v1/cockpit 拉取
        if (!ev && !this.skippedInitialLiveBoard && ((this.data && Date.now() < this.initialFreshUntil) || this.reading)) {
          this.skippedInitialLiveBoard = true;
          return;
        }
        // 激活会话已由 SSE 增量流实时推送：本会话自己的 input / intervention 事件不必再触发整份 /api/v1/cockpit 拉取
        if (ev && this.sessionStreamLive && this.sessionStreamStageId) {
          if (
            ev.type === 'stage_task.input'
            && ev.payload.inputSeq !== 0
            && (ev.payload.stageId === this.sessionStreamStageId || ev.payload.workItemId === this.selected)
          ) {
            return;
          }
          if (ev.type === 'intervention.recorded' && ev.payload.intervention?.workItemId === this.selected) {
            const cat = ev.payload.intervention.category;
            if (this.data?.todayInterventions && (cat === 'called' || cat === 'proactive' || cat === 'acceptance' || cat === 'handoff' || cat === 'escape')) {
              this.data = {
                ...this.data,
                todayInterventions: { ...this.data.todayInterventions, [cat]: (this.data.todayInterventions[cat] ?? 0) + 1 },
              };
              this.render();
            }
            return;
          }
        }
        // 仅变更协作策略的 work_item.updated：session SSE 已覆盖则跳过；否则若在途本地 PATCH 则等回包，闲置时直接消费事件携带的权威策略（含其他标签页修改），不触发整份 /api/v1/cockpit 拉取
        if (ev && ev.type === 'work_item.updated' && ev.payload.collaborationOnly) {
          const changedWi = ev.payload.workItem;
          const changedId = changedWi?.id;
          const localItem = changedId ? this.data?.items.find(candidate => candidate.workItem.id === changedId) : undefined;
          const stageId = localItem?.stage.id;
          if (this.sessionStreamLive && this.sessionStreamStageId && changedId === this.selected) {
            return;
          }
          if (localItem && stageId) {
            if (this.collabPatchInFlight.has(stageId) || this.pendingCollabLocks.has(stageId)) {
              const lockPolicy = this.pendingCollabLocks.get(stageId)?.policy;
              if (!this.collabPolicyFieldsEqual(changedWi.collaboration, lockPolicy)) {
                this.collabNeedsReconcile.add(stageId);
              }
              return;
            }
            if (changedWi.collaboration) {
              const recentGuard = this.recentConfirmedCollab.get(stageId);
              if (recentGuard) {
                if (Date.now() - recentGuard.confirmedAt > 1_500 || this.collabPolicyFieldsEqual(changedWi.collaboration, recentGuard.confirmed)) {
                  this.recentConfirmedCollab.delete(stageId);
                } else if (recentGuard.baseline && this.collabPolicyFieldsEqual(changedWi.collaboration, recentGuard.baseline)) {
                  return;
                } else {
                  this.recentConfirmedCollab.delete(stageId);
                }
              }
              localItem.workItem = { ...localItem.workItem, collaboration: changedWi.collaboration };
              localItem.session = {
                ...localItem.session,
                collaboration: this.mergeCollabPolicyUpdate(localItem.session.collaboration, {
                  policy: changedWi.collaboration,
                }),
              };
              this.collabStageVersion.set(stageId, (this.collabStageVersion.get(stageId) ?? 0) + 1);
              this.sessionLru?.set(localItem);
              if (this.current?.workItem.id === changedId) this.renderSession(localItem);
              return;
            }
          }
        }
        if (ev && (ev.type === 'cockpit.engines.updated' || ev.type === 'cockpit.accounts.updated') && this.activeView === 'engines') {
          void this.enginesCtrl?.load();
        }
        void this.refresh();
      },
      onState: state => {
        const prevKind = this.state.kind;
        this.state = state;
        if (state.kind !== 'connecting' && resolveInitialLive) {
          const done = resolveInitialLive;
          resolveInitialLive = undefined;
          done();
        }
        if ((prevKind === 'live') !== (state.kind === 'live')) {
          this.schedulePoll();
          if (state.kind === 'live') void this.refreshCoreHealth(true);
        }
        this.render();
        if (state.kind === 'unauthorized') this.onSignOut(state.reason);
      },
      ...(this.timing.minRetryMs !== undefined ? { minRetryMs: this.timing.minRetryMs } : {}),
      ...(this.timing.maxRetryMs !== undefined ? { maxRetryMs: this.timing.maxRetryMs } : {}),
    });
    void this.live.start();
    void this.refreshCoreHealth(true);
    this.schedulePoll();
    if (this.data) {
      if (initialLiveSettled && this.state.kind === 'connecting') {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          initialLiveSettled,
          new Promise<void>(resolve => { timer = setTimeout(resolve, 150); }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
      }
      this.syncSessionStream();
    } else {
      await this.refresh();
    }
  }
  stop(): void {
    this.cancelActiveEffortDrag();
    this.cancelWorkbenchResize();
    this.cancelNavResize();
    this.clearWorkbenchTimers();
    this.destroyEditorHost();
    this.destroyDiffHost();
    this.stopRunningClockTimer();
    this.cancelStreamRender();
    this.cancelDelegationWorkbenchRender();
    clearTimeout(this.hoverPrefetchTimer);
    this.hoverPrefetchTimer = undefined;
    this.hoverPrefetchTarget = undefined;
    clearTimeout(this.handoffHoverTimer);
    this.handoffHoverTimer = undefined;
    this.handoffPointerTrail = [];
    this.prefetchInFlight.clear();
    if (this.scrollRaf !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.scrollRaf);
    this.scrollRaf = undefined;
    this.pendingScrollLog = undefined;
    this.pendingScrollPopoverSync = false;
    this.sessionScroll?.dispose();
    this.sessionScroll = undefined;
    if (this.resizeRaf !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.resizeRaf);
    this.resizeRaf = undefined;
    if (this.popoverRepositionRaf !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.popoverRepositionRaf);
    this.popoverRepositionRaf = undefined;
    this.popoverResizeObserver?.disconnect();
    this.popoverResizeObserver = undefined;
    this.observedPopoverComposer = undefined;
    this.stopSessionStream();
    this.stopChildDelegationStream();
    this.enginesCtrl?.destroy();
    this.mobileSettingsLoadSeq++;
    this.mobileSettingsCtrl?.destroy();
    this.mobileSettingsCtrl = undefined;
    this.lifetime.abort(); this.live?.stop(); clearTimeout(this.pollTimer);
    clearTimeout(this.coreRestartNoticeTimer);
    this.coreRestartNoticeTimer = undefined;
    this.collabPatchInFlight.clear();
    this.collabPatchQueued.clear();
    this.collabNeedsReconcile.clear();
    this.pendingCollabLocks.clear();
    this.recentConfirmedCollab.clear();
    this.lastConfirmedCollabPolicy.clear();
    clearTimeout(this.projectNoticeTimer); clearTimeout(this.projectInspectTimer);
    this.attachments.clearAll();
    for (const taken of this.inflightTakenAttachments) this.attachments.release(taken);
    this.inflightTakenAttachments.clear();
    for (const preview of this.attachmentPreviews.values()) void preview.then(url => URL.revokeObjectURL(url), () => undefined);
    this.attachmentPreviews.clear();
    for (const preview of this.fileImages.values()) void preview.then(url => URL.revokeObjectURL(url), () => undefined);
    this.fileImages.clear();
    this.failedFileImages.clear();
    this.sessionLru.clear();
    this.sessionLogDomCache.clear();
  }
  private stopRunningClockTimer(): void {
    if (this.runningClockTimer !== undefined) {
      clearInterval(this.runningClockTimer);
      this.runningClockTimer = undefined;
    }
  }
  private getShellRefs(): CockpitShellRefs | undefined {
    const main = this.root.firstElementChild as HTMLElement | null;
    if (!main) {
      this.shellRefs = undefined;
      return undefined;
    }
    if (this.shellRefs && this.shellRefs.main === main && main.isConnected) {
      return this.shellRefs;
    }
    const rail = findDirectChild(main, el => el.classList.contains('cockpit-rail'));
    const body = findDirectChild(main, el => el.hasAttribute('data-cockpit-body'))
      ?? this.root.querySelector<HTMLElement>('[data-cockpit-body]');
    const nav = (body ? findDirectChild(body, el => el.hasAttribute('data-cockpit-nav')) : undefined)
      ?? this.root.querySelector<HTMLElement>('[data-cockpit-nav]');
    const content = (body ? findDirectChild(body, el => el.hasAttribute('data-cockpit-content')) : undefined)
      ?? this.root.querySelector<HTMLElement>('[data-cockpit-content]');
    const skillsHost = body ? findDirectChild(body, el => el.hasAttribute('data-cockpit-skills-host')) ?? null : null;
    const enginesHost = body ? findDirectChild(body, el => el.hasAttribute('data-cockpit-engines-host')) ?? null : null;
    const contextMenu = findDirectChild(main, el => el.hasAttribute('data-session-context-menu')) ?? null;
    const projectMenu = findDirectChild(main, el => el.hasAttribute('data-project-menu')) ?? null;
    const confirmDialog = (findDirectChild(main, el => el.hasAttribute('data-session-confirm')) as HTMLDialogElement | undefined) ?? null;
    const queryMeta = <T extends HTMLElement>(sel: string): T | null =>
      rail ? rail.querySelector<T>(sel) : (findDirectChild(main, el => el.matches(sel)) as T | undefined) ?? null;
    const refs: CockpitShellRefs = {
      main,
      connection: queryMeta<HTMLElement>('[data-cockpit-connection]') ?? (rail ? null : this.root.querySelector<HTMLElement>('[data-cockpit-connection]')),
      notification: queryMeta<HTMLElement>('[data-cockpit-notification]'),
      today: queryMeta<HTMLElement>('[data-cockpit-today]') ?? (rail ? null : this.root.querySelector<HTMLElement>('[data-cockpit-today]')),
      body,
      nav,
      content,
      skillsHost,
      enginesHost,
      contextMenu,
      projectMenu,
      confirmDialog,
      navBtn: rail?.querySelector<HTMLButtonElement>('[data-rail-toggle-nav]') ?? null,
      navTip: rail?.querySelector<HTMLElement>('[data-rail-nav-tip]') ?? null,
      skillsBtn: rail?.querySelector<HTMLButtonElement>('[data-rail-skills]') ?? null,
      skillsBadge: rail?.querySelector<HTMLElement>('[data-rail-skills-badge]') ?? null,
      skillsTip: rail?.querySelector<HTMLElement>('[data-rail-skills-tip]') ?? null,
      enginesToggle: rail?.querySelector<HTMLButtonElement>('[data-rail-engines]') ?? null,
      enginesBadge: rail?.querySelector<HTMLElement>('[data-rail-engines-badge]') ?? null,
      enginesTip: rail?.querySelector<HTMLElement>('[data-rail-engines-tip]') ?? null,
      themeToggle: rail?.querySelector<HTMLButtonElement>('[data-rail-popover-toggle="theme"]') ?? null,
      themeIcon: rail?.querySelector<HTMLElement>('[data-rail-theme-icon]') ?? null,
      themeTip: rail?.querySelector<HTMLElement>('[data-rail-theme-tip]') ?? null,
      themeChecks: {
        system: rail?.querySelector<HTMLElement>('[data-theme-check="system"]') ?? null,
        light: rail?.querySelector<HTMLElement>('[data-theme-check="light"]') ?? null,
        dark: rail?.querySelector<HTMLElement>('[data-theme-check="dark"]') ?? null,
      },
      themePanel: rail?.querySelector<HTMLElement>('[data-rail-popover="theme"]') ?? null,
      coreToggle: rail?.querySelector<HTMLButtonElement>('[data-rail-popover-toggle="core"]') ?? null,
      coreBadge: rail?.querySelector<HTMLElement>('[data-rail-core-badge]') ?? null,
      coreTip: rail?.querySelector<HTMLElement>('[data-rail-core-tip]') ?? null,
      corePanel: rail?.querySelector<HTMLElement>('[data-rail-popover="core"]') ?? null,
      coreVersion: rail?.querySelector<HTMLElement>('[data-cockpit-core-version]') ?? null,
      restartCoreBtn: rail?.querySelector<HTMLButtonElement>('[data-restart-core]') ?? null,
      restartCoreMeta: rail?.querySelector<HTMLElement>('[data-restart-core-meta]') ?? null,
      coreSyncBanner: findDirectChild(main, el => el.hasAttribute('data-core-sync-banner')) ?? null,
    };
    this.shellRefs = refs;
    return refs;
  }

  private captureSessionRefs(content: HTMLElement, workItemId: string): CockpitSessionRefs | undefined {
    const workspace = findDirectChild(content, el => el.hasAttribute('data-session-workspace'));
    const chatPane = (workspace ? findDirectChild(workspace, el => el.hasAttribute('data-session-chat-pane')) : undefined) ?? content;
    const workbench = workspace ? findDirectChild(workspace, el => el.hasAttribute('data-session-workbench')) : undefined;
    const workbenchHandle = workspace ? findDirectChild(workspace, el => el.hasAttribute('data-workbench-resize')) ?? null : null;
    const head = findDirectChild(chatPane, el => el.hasAttribute('data-session-head'));
    const banners = findDirectChild(chatPane, el => el.hasAttribute('data-session-banners')) ?? null;
    const logShell = findDirectChild(chatPane, el => el.classList.contains('session-log-shell'));
    const log = (logShell ? findDirectChild(logShell, el => el.hasAttribute('data-session-log')) : undefined)
      ?? findDirectChild(chatPane, el => el.hasAttribute('data-session-log'));
    const scrollBottomBtn = (logShell ? findDirectChild(logShell, el => el.hasAttribute('data-session-scroll-bottom')) : undefined) as HTMLButtonElement | undefined;
    const composeWrap = findDirectChild(chatPane, el => el.classList.contains('session-compose-wrap'));
    const diff = (workbench ? workbench.querySelector<HTMLElement>('[data-session-diff]') : findDirectChild(content, el => el.hasAttribute('data-session-diff'))) ?? null;
    if (!head || !log || !composeWrap) return undefined;
    const threshold = composeWrap.querySelector<HTMLElement>('[data-session-threshold]');
    const approvals = composeWrap.querySelector<HTMLElement>('[data-session-approvals]');
    const input = composeWrap.querySelector<HTMLTextAreaElement>('[name="input"]');
    const composerAddWrap = composeWrap.querySelector<HTMLElement>('[data-composer-add-wrap="session"]');
    const switchSlot = composeWrap.querySelector<HTMLElement>('[data-session-switch]');
    const switchStrip = composeWrap.querySelector<HTMLElement>('[data-session-switch-strip]');
    const contextSlot = composeWrap.querySelector<HTMLElement>('[data-session-context]');
    const composeControls = composeWrap.querySelector<HTMLElement>('[data-session-compose-controls]');
    const primaryBtn = composeWrap.querySelector<HTMLButtonElement>('[data-session-primary]');
    const inputNote = composeWrap.querySelector<HTMLElement>('[data-input-note]');
    const hints = composeWrap.querySelector<HTMLElement>('[data-session-compose-hints]');
    if (!threshold || !approvals || !input || !composerAddWrap || !switchSlot || !switchStrip || !contextSlot || !composeControls || !primaryBtn || !inputNote || !hints) {
      return undefined;
    }
    return {
      content,
      workItemId,
      workspace: workspace ?? null,
      head,
      banners,
      log,
      scrollBottomBtn: scrollBottomBtn ?? null,
      composeWrap,
      threshold,
      approvals,
      collabBar: composeWrap.querySelector<HTMLElement>('[data-session-collab-bar]'),
      goalBar: composeWrap.querySelector<HTMLElement>('[data-session-goal-bar]'),
      handoffPaletteHost: composeWrap.querySelector<HTMLElement>('[data-handoff-palette-host]'),
      switchStrip,
      attachmentsSlot: composeWrap.querySelector<HTMLElement>('[data-composer-attachments]'),
      attachInput: composeWrap.querySelector<HTMLInputElement>('[data-attach-input]'),
      replyEditor: composeWrap.querySelector<HTMLElement>('[data-composer-editor="session"]'),
      input,
      composerAddWrap,
      switchSlot,
      collabSlot: composeWrap.querySelector<HTMLElement>('[data-session-collab]'),
      sessionGoalChip: composeWrap.querySelector<HTMLElement>('[data-session-goal-chip]'),
      sessionSpeed: composeWrap.querySelector<HTMLElement>('[data-session-speed]'),
      contextSlot,
      composeControls,
      primaryBtn,
      composeFoot: composeWrap.querySelector<HTMLElement>('.session-compose-foot'),
      inputNote,
      hints,
      feedback: composeWrap.querySelector<HTMLElement>('[data-cockpit-feedback]'),
      diff,
      workbenchHandle,
      workbenchPane: workbench ?? null,
      wbTabs: workbench?.querySelector<HTMLElement>('[data-wb-tabs]') ?? null,
      wbMaxBtn: workbench?.querySelector<HTMLButtonElement>('[data-wb-maximize]') ?? null,
      wbFileDrawer: workbench?.querySelector<HTMLElement>('[data-session-file]') ?? null,
      wbDelegationDrawer: workbench?.querySelector<HTMLElement>('[data-session-delegation]') ?? null,
      wbTreePane: workbench?.querySelector<HTMLElement>('[data-wb-tree-pane]') ?? null,
      wbTreeToggleBtn: workbench?.querySelector<HTMLButtonElement>('[data-wb-toggle-tree]') ?? null,
    };
  }

  private getSessionRefs(workItemId?: string): CockpitSessionRefs | undefined {
    const refs = this.sessionRefs;
    if (!refs) return undefined;
    if (workItemId !== undefined && refs.workItemId !== workItemId) return undefined;
    if (!refs.log.isConnected || !refs.content.contains(refs.log)) {
      this.sessionRefs = undefined;
      return undefined;
    }
    return refs;
  }

  private syncRunningClockTimer(): void {
    const goalTicking = Boolean(this.current?.session.goal && ['active', 'cancelling'].includes(this.current.session.goal.status));
    const delegationTicking = Boolean(this.current?.session.collaboration?.delegations.some(d => isActiveDelegationStatus(d.status)));
    const shouldRun = !this.lifetime.signal.aborted
      && this.activeView === 'sessions'
      && (this.current?.session.state === 'running' || goalTicking || delegationTicking);
    if (!shouldRun) {
      this.stopRunningClockTimer();
      return;
    }
    if (this.runningClockTimer !== undefined) return;
    const timer = setInterval(() => {
      if (this.lifetime.signal.aborted) { this.stopRunningClockTimer(); return; }
      if (typeof document !== 'undefined' && document.hidden && !isJsdomEnvironment()) return;
      const item = this.current;
      const activeGoal = Boolean(item?.session.goal && ['active', 'cancelling'].includes(item.session.goal.status));
      const activeDel = Boolean(item?.session.collaboration?.delegations.some(d => isActiveDelegationStatus(d.status)));
      if (!item || (item.session.state !== 'running' && !activeGoal && !activeDel) || this.activeView !== 'sessions') {
        this.stopRunningClockTimer();
        return;
      }
      const content = this.getShellRefs()?.content ?? this.root.querySelector<HTMLElement>('[data-cockpit-content]');
      if (!content || content.dataset.session !== item.workItem.id) return;
      this.updateRunningStatusUi(item, content);
    }, 1000);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.runningClockTimer = timer;
  }
  private cancelStreamRender(): void {
    if (this.streamRenderRaf !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.streamRenderRaf);
    }
    this.streamRenderRaf = undefined;
  }
  private scheduleStreamRender(): void {
    if (this.lifetime.signal.aborted) return;
    const flush = () => {
      this.streamRenderRaf = undefined;
      if (this.lifetime.signal.aborted) return;
      const fastId = this.streamFastPatchWorkItemId;
      this.streamFastPatchWorkItemId = undefined;
      if (fastId && fastId === this.selected && this.activeView === 'sessions' && this.current && this.getSessionRefs(fastId)) {
        this.renderSession(this.current);
        return;
      }
      this.render();
    };
    if (typeof requestAnimationFrame !== 'function') {
      flush();
      return;
    }
    if (this.streamRenderRaf !== undefined) return;
    this.streamRenderRaf = requestAnimationFrame(flush);
  }
  private pruneOptimisticInputs(item: CockpitItem): void {
    const list = this.optimisticInputs?.get(item.workItem.id);
    if (!list?.length) return;
    const pendingSet = new Set(item.session.pendingInputs);
    const allServerInputs = [...item.session.pendingInputs, ...item.session.rounds.flatMap(round => round.inputs)];
    const consumedServerInputs = new Set<SessionInput>();
    const now = Date.now();
    const remaining = list.filter(entry => {
      // 1. 精确 clientMessageId 匹配（最高优先级：即便此前 HTTP 回包丢失标了 failedError，只要 SSE 已带回同 ID 服务端记录就立即收起假失败气泡）
      const matchedById = allServerInputs.find(serverInput => !consumedServerInputs.has(serverInput) && serverInput.clientMessageId && serverInput.clientMessageId === entry.localId);
      if (matchedById) {
        consumedServerInputs.add(matchedById);
        return false;
      }
      // 2. 尚未拿到服务端 202 的本地失败气泡绝不回退到文本/序号模糊匹配，避免被另一条同文消息（如 ID=A）误确认而丢失未送达消息 B
      if (entry.failedError) return true;
      const entryMs = Date.parse(entry.at);
      // 3. 兼容未回传 clientMessageId 的旧服务端：严禁命中带不同 clientMessageId 的记录，并强制核验服务端真实 attempt，
      //    多 attempt 场景下若旧轮次既无 clientMessageId 又无 attempt 字段，绝不凭 10 秒时间窗或同序号误消新 attempt 气泡
      const sameAttemptEligible = (serverInput: SessionInput): boolean => {
        if (serverInput.clientMessageId && serverInput.clientMessageId !== entry.localId) return false;
        const serverAttempt = serverInput.attempt ?? (pendingSet.has(serverInput) ? item.stage.attempts : undefined);
        if (serverAttempt !== undefined) return serverAttempt === entry.attempt;
        return entry.attempt === 1 && item.stage.attempts === 1;
      };
      if (entry.seq !== undefined && entry.seq > 0 && entry.attempt === item.stage.attempts) {
        const matchedBySeq = allServerInputs.find(serverInput => {
          if (consumedServerInputs.has(serverInput)) return false;
          if (!sameAttemptEligible(serverInput)) return false;
          if (serverInput.seq !== entry.seq) return false;
          if (pendingSet.has(serverInput)) return true;
          if (serverInput.text.trim() !== entry.text.trim()) return false;
          if ((serverInput.attachments?.length ?? 0) !== (entry.attachments?.length ?? 0)) return false;
          const serverMs = Date.parse(serverInput.at);
          return Number.isFinite(entryMs) && Number.isFinite(serverMs) && serverMs >= entryMs - 10_000;
        });
        if (matchedBySeq) {
          consumedServerInputs.add(matchedBySeq);
          return false;
        }
      }
      const matched = allServerInputs.find(serverInput => {
        if (consumedServerInputs.has(serverInput)) return false;
        if (!sameAttemptEligible(serverInput)) return false;
        if (entry.attempt === item.stage.attempts && serverInput.seq <= entry.minServerSeq) return false;
        if (serverInput.text.trim() !== entry.text.trim()) return false;
        if ((serverInput.attachments?.length ?? 0) !== (entry.attachments?.length ?? 0)) return false;
        const serverMs = Date.parse(serverInput.at);
        return Number.isFinite(entryMs) && Number.isFinite(serverMs) && serverMs >= entryMs - 10_000;
      });
      if (matched) {
        consumedServerInputs.add(matched);
        return false;
      }
      if (entry.attempt !== item.stage.attempts && entry.seq !== undefined && entry.seq > 0) return false;
      if (entry.seq !== undefined && Number.isFinite(entryMs) && now - entryMs > 30_000) return false;
      return true;
    });
    if (remaining.length) this.optimisticInputs.set(item.workItem.id, remaining);
    else this.optimisticInputs.delete(item.workItem.id);
  }
  private mergedPendingInputs(item: CockpitItem): Array<SessionInput & { localId?: string; failedError?: string }> {
    this.pruneOptimisticInputs(item);
    const optimistic = this.optimisticInputs?.get(item.workItem.id);
    if (!optimistic?.length) return item.session.pendingInputs;
    return [
      ...item.session.pendingInputs,
      ...optimistic.map((entry, idx): SessionInput & { localId?: string; failedError?: string } => ({
        seq: entry.seq && entry.seq > 0 ? entry.seq : -(idx + 1),
        text: entry.text,
        at: entry.at,
        delivered: false,
        localId: entry.localId,
        ...(entry.failedError ? { failedError: entry.failedError } : {}),
        ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
      })),
    ];
  }
  private findAlternateReadyAccount(item: CockpitItem, engine: string, failedAccountId?: string): { id: string; label: string } | undefined {
    const engStatus = this.data?.engines?.find(e => e.engine === engine);
    const list = engStatus?.accountsPreview ?? [];
    if (!list.length) return undefined;
    const currentId = failedAccountId ?? item.session.account?.id ?? item.workItem.accountId ?? engStatus?.activeAccountId;
    const project = cockpitProjects(this.data).find(p => p.id === item.workItem.projectId);
    const policy = project?.accountPolicies?.[engine as keyof NonNullable<typeof project.accountPolicies>];
    const allowedSet = policy && (policy.mode === 'pin' || policy.mode === 'allowlist') ? new Set(policy.allowedAccountIds) : undefined;
    const candidate = list.find(acct =>
      acct.id !== currentId
      && acct.enabled
      && acct.status === 'ready'
      && (!policy?.blockRelays || (acct.kind !== 'relay' && acct.routeKind !== 'relay'))
      && (!allowedSet || allowedSet.has(acct.id)),
    );
    return candidate ? { id: candidate.id, label: candidate.label } : undefined;
  }
  private canSessionWakeReply(item: CockpitItem): boolean {
    const { session } = item;
    if (item.workItem.archivedAt || session.state === 'accepted' || session.state === 'elsewhere') return false;
    if (session.resume?.available && (session.hibernated || item.stage.status === 'needs_attention' || item.stage.status === 'failed')) {
      return true;
    }
    return Boolean(session.fault?.recoverable && (session.resume?.available || (session.restart?.available && session.restart.kind === 'start')));
  }
  private activePollIntervalMs(): number {
    if (this.sessionStreamLive && this.state.kind === 'live') {
      return this.timing.reconcileIntervalMs ?? 15_000;
    }
    return this.timing.pollIntervalMs ?? 1500;
  }
  private schedulePoll(): void {
    if (this.lifetime.signal.aborted) return;
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      if (this.lifetime.signal.aborted) return;
      void this.refresh().finally(() => this.schedulePoll());
    }, this.activePollIntervalMs());
  }
  private stopSessionStream(): void {
    this.sessionStreamAbort?.abort();
    this.sessionStreamAbort = undefined;
    this.sessionStreamStageId = undefined;
    if (this.sessionStreamLive) {
      this.sessionStreamLive = false;
      this.schedulePoll();
    }
  }
  private setLoadedOlderRounds(key: string, rounds: SessionRound[]): void {
    const trimmed = [...rounds];
    let bytes = 0;
    for (const round of trimmed) bytes += estimateClientRoundBytes(round);
    while (trimmed.length > 0 && bytes > LOADED_OLDER_ROUNDS_MAX_BYTES) {
      const dropped = trimmed.shift()!;
      bytes -= estimateClientRoundBytes(dropped);
    }
    if (trimmed.length > 0) this.loadedOlderRounds.set(key, trimmed);
    else this.loadedOlderRounds.delete(key);
  }

  private mergeOlderRoundsIntoItem(item: CockpitItem): CockpitItem {
    const key = `${item.workItem.id}:${item.stage.attempts}`;
    if (item.workItem.id !== this.selected) {
      this.summaryRounds.delete(key);
      this.loadedOlderRounds.delete(key);
      return item;
    }
    const previousSummary = this.summaryRounds.get(key);
    const latest = item.session.rounds;
    const existingOlder = this.loadedOlderRounds.get(key);
    if (item.session.history && existingOlder?.length && previousSummary?.length && latest.length && latest[0].number > previousSummary[0].number) {
      const displaced = previousSummary.filter(round => round.number < latest[0].number);
      if (displaced.length) {
        this.setLoadedOlderRounds(key, mergeSessionRoundsByNumber(existingOlder, displaced));
      }
    }
    if (item.session.history) this.summaryRounds.set(key, latest);
    const older = this.loadedOlderRounds.get(key);
    if (!older?.length) return item;
    // 冲突时永远以较新的 latest 为准，不让陈旧缓存覆盖实时轮次
    const rounds = mergeSessionRoundsByNumber(older, latest);
    const oldestNum = rounds[0]?.number ?? 1;
    const history = item.session.history
      ? {
        totalRounds: Math.max(item.session.history.totalRounds, rounds.at(-1)?.number ?? rounds.length),
        hasEarlier: oldestNum > 1,
        ...(oldestNum > 1 ? { nextBeforeRound: oldestNum } : {}),
      }
      : undefined;
    return { ...item, session: { ...item.session, rounds, ...(history ? { history } : {}) } };
  }
  private applyPendingConfigLock(item: CockpitItem): CockpitItem {
    const key = `${item.stage.id}:${item.stage.attempts}`;
    const lock = this.pendingConfigLocks.get(key);
    const collabLock = this.pendingCollabLocks.get(item.stage.id);
    let recentGuard = collabLock ? undefined : this.recentConfirmedCollab.get(item.stage.id);
    if (recentGuard) {
      const incomingPolicy = item.session.collaboration?.policy;
      const expired = Date.now() - recentGuard.confirmedAt > 1_500;
      if (expired || (incomingPolicy && this.collabPolicyFieldsEqual(incomingPolicy, recentGuard.confirmed))) {
        this.recentConfirmedCollab.delete(item.stage.id);
        recentGuard = undefined;
      } else if (
        incomingPolicy
        && recentGuard.baseline
        && !this.collabPolicyFieldsEqual(incomingPolicy, recentGuard.baseline)
      ) {
        // 第三方客户端把策略改成了新值（既不是刚确认的新值也不是旧基线）：立即放行权威新态
        this.recentConfirmedCollab.delete(item.stage.id);
        recentGuard = undefined;
      }
    }
    const pinnedCollabPolicy = collabLock?.policy ?? recentGuard?.confirmed;
    if (!lock && !pinnedCollabPolicy) return item;
    let nextCollaboration = item.session.collaboration;
    if (pinnedCollabPolicy) {
      nextCollaboration = nextCollaboration
        ? {
          ...nextCollaboration,
          policy: pinnedCollabPolicy,
          activeChainLimit: Math.max(nextCollaboration.activeChainUsed, pinnedCollabPolicy.maxDelegationsPerChain),
        }
        : {
          policy: pinnedCollabPolicy,
          activeChainUsed: 0,
          activeChainLimit: pinnedCollabPolicy.maxDelegationsPerChain,
          waitingForDelegations: false,
          autoResumePaused: false,
          delegations: [],
        };
    }
    return {
      ...item,
      session: {
        ...item.session,
        ...(lock?.model ? { model: lock.model } : {}),
        ...(lock?.effort ? { effort: lock.effort } : {}),
        ...(lock?.serviceTier ? { serviceTier: lock.serviceTier } : {}),
        ...(pinnedCollabPolicy ? { collaboration: nextCollaboration } : {}),
      },
    };
  }

  private isSidebarSummaryEqual(prev: CockpitItem, next: CockpitItem): boolean {
    if (
      prev.workItem.title !== next.workItem.title
      || prev.workItem.archivedAt !== next.workItem.archivedAt
      || prev.stage.status !== next.stage.status
      || prev.stage.agentId !== next.stage.agentId
      || prev.session.state !== next.session.state
      || prev.session.goal?.status !== next.session.goal?.status
      || effectiveSessionWorkspaceMode(prev) !== effectiveSessionWorkspaceMode(next)
      || isWorktreePinned(prev) !== isWorktreePinned(next)
      || sessionStatusDot(prev) !== sessionStatusDot(next)
      || sessionLabel(prev) !== sessionLabel(next)
    ) return false;
    const prevDlgs = prev.session.collaboration?.delegations;
    const nextDlgs = next.session.collaboration?.delegations;
    if ((prevDlgs?.length ?? 0) !== (nextDlgs?.length ?? 0)) return false;
    if (prevDlgs && nextDlgs) {
      for (let i = 0; i < prevDlgs.length; i++) {
        const a = prevDlgs[i];
        const b = nextDlgs[i];
        if (
          a.id !== b.id
          || a.status !== b.status
          || a.title !== b.title
          || a.targetAgentId !== b.targetAgentId
          || (a.readonlyBreachFiles?.length ?? 0) !== (b.readonlyBreachFiles?.length ?? 0)
        ) return false;
      }
    }
    return true;
  }

  private replaceSessionItem(updated: CockpitItem, options: { deferRender?: boolean } = {}): void {
    if (!this.data) return;
    const idx = this.data.items.findIndex(candidate => candidate.workItem.id === updated.workItem.id);
    if (idx < 0) return;
    const prevItem = this.data.items[idx];
    const guarded = this.applyPendingConfigLock(updated);
    const prevPolicy = prevItem.session.collaboration?.policy;
    const nextPolicy = guarded.session.collaboration?.policy;
    if (prevPolicy !== nextPolicy && JSON.stringify(prevPolicy ?? null) !== JSON.stringify(nextPolicy ?? null)) {
      this.collabStageVersion.set(guarded.stage.id, (this.collabStageVersion.get(guarded.stage.id) ?? 0) + 1);
    }
    this.sessionStreamSeq++;
    this.pruneOptimisticInputs(guarded);
    this.data = {
      ...this.data,
      items: [...this.data.items.slice(0, idx), guarded, ...this.data.items.slice(idx + 1)],
    };
    this.sessionLru?.set(guarded);
    const pureRunningDelta = prevItem.session.state === 'running'
      && guarded.session.state === 'running'
      && prevItem.session.approvals.length === 0
      && guarded.session.approvals.length === 0
      && !(guarded.session.collaboration?.pendingApprovals?.length);
    if (!pureRunningDelta) this.notifyWaiting(this.data);
    if (options.deferRender) {
      const canFastPatch = guarded.workItem.id === this.selected
        && this.activeView === 'sessions'
        && Boolean(this.getSessionRefs(guarded.workItem.id))
        && this.isSidebarSummaryEqual(prevItem, guarded)
        && (this.streamRenderRaf === undefined || this.streamFastPatchWorkItemId === guarded.workItem.id);
      this.streamFastPatchWorkItemId = canFastPatch ? guarded.workItem.id : undefined;
      this.scheduleStreamRender();
    } else {
      this.streamFastPatchWorkItemId = undefined;
      this.render();
    }
  }
  private syncSessionStream(): void {
    if (this.lifetime.signal.aborted || !this.data?.sessionStream || this.sessionStreamUnsupported) {
      this.stopSessionStream();
      return;
    }
    const item = this.current;
    const targetStageId = item && !item.workItem.archivedAt && item.stage.status !== 'completed' && !this.goneStreamStages.has(item.stage.id)
      ? item.stage.id
      : undefined;
    if (!targetStageId) {
      this.stopSessionStream();
      return;
    }
    if (this.sessionStreamStageId === targetStageId && this.sessionStreamAbort && !this.sessionStreamAbort.signal.aborted) {
      return;
    }
    this.stopSessionStream();
    const abort = new AbortController();
    this.sessionStreamAbort = abort;
    this.sessionStreamStageId = targetStageId;
    const onLifetimeAbort = () => abort.abort();
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    const min = this.timing.minRetryMs ?? 500;
    const max = this.timing.maxRetryMs ?? 10_000;
    void (async () => {
      let delay = min;
      try {
        while (!abort.signal.aborted && !this.lifetime.signal.aborted) {
          try {
            await streamSessionEvents(this.client.baseUrl, this.client.token, targetStageId, {
              onOpen: () => {
                delay = min;
                if (!abort.signal.aborted && !this.sessionStreamLive) {
                  this.sessionStreamLive = true;
                  this.schedulePoll();
                }
              },
              onSnapshot: ({ item: incoming }) => {
                if (abort.signal.aborted) return;
                const merged = this.mergeOlderRoundsIntoItem(incoming);
                this.replaceSessionItem(merged);
                if (incoming.workItem.archivedAt || incoming.stage.status === 'completed') {
                  abort.abort();
                }
              },
              onPatch: (patch: SessionStreamPatch) => {
                if (abort.signal.aborted || !this.data) return;
                const existing = this.data.items.find(candidate => candidate.stage.id === targetStageId);
                if (!existing) return;
                if (existing.stage.attempts !== patch.attempt) {
                  void this.refresh();
                  return;
                }
                const updated = applySessionStreamPatch(existing, patch);
                if (updated) { this.replaceSessionItem(updated, { deferRender: true }); return; }
                // 本地内容与增量对不上（例如视图被旧缓存替换过）：重连这条流拿快照；5 秒内已重连过就改为整份拉一次，避免反复重连
                if (Date.now() - this.sessionStreamResyncAt < 5_000) { void this.refresh(); return; }
                this.sessionStreamResyncAt = Date.now();
                abort.abort();
                this.stopSessionStream();
                this.syncSessionStream();
              },
              onClosed: () => {
                if (!abort.signal.aborted) {
                  abort.abort();
                  void this.refresh();
                }
              },
            }, abort.signal, { limit: SESSION_ROUNDS_PER_PAGE });
            if (abort.signal.aborted || this.lifetime.signal.aborted) return;
            throw new Error('会话增量流已断开');
          } catch (error) {
            if (abort.signal.aborted || this.lifetime.signal.aborted) return;
            if (this.sessionStreamLive) {
              this.sessionStreamLive = false;
              this.schedulePoll();
            }
            if (error instanceof AuthError) {
              this.onSignOut(error.message);
              return;
            }
            if (error instanceof StreamUnsupportedError) {
              this.sessionStreamUnsupported = true;
              return;
            }
            if (error instanceof StreamGoneError) {
              // 只是这个会话没了（被删除）或不再是本机驾驶舱会话：记下不再为它开流，整份拉一次让列表跟上
              this.goneStreamStages.add(targetStageId);
              void this.refresh();
              return;
            }
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, delay);
              abort.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
            });
            delay = Math.min(delay * 2, max);
          }
        }
      } finally {
        this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        if (this.sessionStreamAbort === abort) {
          this.sessionStreamAbort = undefined;
          this.sessionStreamStageId = undefined;
          if (this.sessionStreamLive) {
            this.sessionStreamLive = false;
            this.schedulePoll();
          }
        }
      }
    })();
  }
  focusTask(id: string, delegationId?: string): void {
    if (this.data?.items.some(item => item.workItem.id === id)) {
      this.requestSelect(id, {
        onAfterSelect: delegationId ? () => { void this.openDelegationTab(delegationId); } : undefined,
      });
    } else {
      this.guardWorkbenchUnsaved(() => this.onFactory(id), {
        desc: '离开驾驶舱前是否保存以下文件的修改？',
        saveLabel: '保存并离开',
      });
    }
  }
  private requestSelect(id?: string, options?: { onAfterSelect?: () => void }): void {
    if (this.isWorkbenchUnsavedSaving()) return;
    if (id !== undefined && id === this.selected) {
      this.slashCtrl.close();
      this.closeContextMenu();
      this.closeProjectMenu();
      if (this.activeView !== 'sessions') {
        this.activeView = 'sessions';
        this.render();
      }
      options?.onAfterSelect?.();
      return;
    }
    if (id === undefined && this.selected === undefined) {
      this.select();
      options?.onAfterSelect?.();
      return;
    }
    this.guardWorkbenchUnsaved(() => {
      this.select(id);
      options?.onAfterSelect?.();
    }, {
      desc: id ? '切换会话前是否保存以下文件的修改？' : '前往新建会话前是否保存以下文件的修改？',
      saveLabel: id ? '保存并切换' : '保存并继续',
    });
  }
  private select(id?: string): void {
    this.activeView = 'sessions';
    this.slashCtrl.close();
    const shellMain = this.getShellRefs()?.main;
    if (shellMain) {
      for (const child of shellMain.children) {
        if (child.tagName === 'DIALOG' && (child.hasAttribute('open') || (child as HTMLDialogElement).open)) {
          (child as HTMLDialogElement).close?.();
          child.removeAttribute('open');
        }
      }
    } else {
      for (const openDialog of this.root.querySelectorAll<HTMLDialogElement>('dialog[open]')) {
        openDialog.close?.();
        openDialog.removeAttribute('open');
      }
    }
    this.closeContextMenu();
    this.closeProjectMenu();
    this.closeConfirmDialog();
    this.collabPopoverScope = null;
    this.collabFocusedReviewerSlot = null;
    this.composerAddPopover = null;
    this.closeHandoffPalette(false);
    if (this.pendingActiveDelegationsGuard && this.pendingActiveDelegationsGuard.workItemId !== id) {
      this.pendingActiveDelegationsGuard = undefined;
    }
    if (this.worktreeNotice?.global && this.worktreeNotice.workItemId !== id) {
      this.worktreeNotice = undefined;
    }
    this.resetWorkbench();
    this.collabIntervention = undefined;
    this.collabPanel = undefined;
    this.childOpenSteps.clear();
    this.childOpenGroups.clear();
    // 从某个会话回到新建页：新会话默认开在同一个项目
    if (!id && this.current && cockpitProjects(this.data).some(project => project.id === this.current!.workItem.projectId)) {
      this.newProjectId = this.current.workItem.projectId;
    }
    // 切离旧会话时释放旧会话的已加载历史页，避免未选中会话在桌面囤积正文；未裁剪时把日志 DOM 离屏缓存在 LRU
    const prevSelected = this.selected;
    let prevTrimmed = false;
    if (prevSelected && prevSelected !== id) {
      const prevPrefix = `${prevSelected}:`;
      for (const key of [...this.loadedOlderRounds.keys()]) {
        if (key.startsWith(prevPrefix)) this.loadedOlderRounds.delete(key);
      }
      for (const key of [...this.summaryRounds.keys()]) {
        if (key.startsWith(prevPrefix)) this.summaryRounds.delete(key);
      }
      for (const key of [...this.visibleRoundCounts.keys()]) {
        if (key.startsWith(prevPrefix)) this.visibleRoundCounts.delete(key);
      }
      if (this.data) {
        const prevIdx = this.data.items.findIndex(item => item.workItem.id === prevSelected);
        if (prevIdx >= 0) {
          const prevItem = this.data.items[prevIdx];
          if (prevItem.session.history && prevItem.session.rounds.length > SESSION_ROUNDS_PER_PAGE) {
            prevTrimmed = true;
            const trimmedRounds = prevItem.session.rounds.slice(-SESSION_ROUNDS_PER_PAGE);
            const firstNum = trimmedRounds[0]?.number;
            const trimmedItem: CockpitItem = {
              ...prevItem,
              session: {
                ...prevItem.session,
                rounds: trimmedRounds,
                history: {
                  ...prevItem.session.history,
                  hasEarlier: Boolean(firstNum && firstNum > 1),
                  ...(firstNum && firstNum > 1 ? { nextBeforeRound: firstNum } : {}),
                },
              },
            };
            this.data.items[prevIdx] = trimmedItem;
            this.sessionLru?.set(trimmedItem);
          }
        }
      }
    }
    this.selected = id;
    if (id) {
      const targetIdx = this.data?.items.findIndex(item => item.workItem.id === id) ?? -1;
      const target = targetIdx >= 0 ? this.data!.items[targetIdx] : undefined;
      if (target) {
        const cached = this.sessionLru?.get(id);
        if (cached && cached.stage.attempts === target.stage.attempts && (!cached.session.summaryOnly) && (target.session.summaryOnly || cached.session.rounds.length > target.session.rounds.length)) {
          // 冲突轮次必须以服务端刚拉回的 target 为准，避免切走再切回时旧 LRU 覆盖最新完成轮
          const mergedRounds = target.session.summaryOnly
            ? cached.session.rounds
            : mergeSessionRoundsByNumber(cached.session.rounds, target.session.rounds);
          const oldestNum = mergedRounds[0]?.number ?? 1;
          const history = target.session.history
            ? {
              totalRounds: Math.max(target.session.history.totalRounds, mergedRounds.at(-1)?.number ?? mergedRounds.length),
              hasEarlier: oldestNum > 1,
              ...(oldestNum > 1 ? { nextBeforeRound: oldestNum } : {}),
            }
            : undefined;
          const hydrated = target.session.summaryOnly
            ? { ...target, session: { ...cached.session } }
            : { ...target, session: { ...target.session, rounds: mergedRounds, ...(history ? { history } : {}) } };
          this.data!.items[targetIdx] = hydrated;
          this.sessionLru.set(hydrated);
        } else if (!target.session.summaryOnly) {
          this.sessionLru?.set(target);
        }
        if (target.session.history && !target.session.summaryOnly) {
          this.summaryRounds.set(`${target.workItem.id}:${target.stage.attempts}`, target.session.rounds);
        }
        if (target.session.summaryOnly) {
          void this.loadSessionDetail(target);
        }
      }
      if (target && !isArchivedSession(target)) {
        const pid = target.workItem.projectId || this.data?.project?.id || 'agent-os';
        this.collapsedProjects.delete(pid);
      }
    }
    if (prevSelected && prevSelected !== id && !prevTrimmed) {
      this.stashCurrentSessionLogDom();
    }
    this.logKey = ''; this.formKey = ''; this.sessionTokenSyncKey = ''; this.focusedQuestion = ''; this.error = '';
    this.headerCustomModel = { workItemId: id ?? '', open: false, draft: '' };
    this.modelEffortPopover = null;
    this.permissionPopover = null;
    this.serviceTierPopover = null;
    this.agentPopoverOpen = false;
    this.projectPopoverOpen = false;
    this.contextPopoverOpen = false;
    this.sessionMoreMenuOpen = false;
    this.sessionOverviewOpen = false;
    this.escapeOptions = false;
    this.effortFallbackNotice = '';
    this.cancelActiveEffortDrag();
    this.render();
    this.syncSessionStream();
    const activeRefs = id ? this.getSessionRefs(id) : undefined;
    const field = activeRefs?.replyEditor
      ?? activeRefs?.input
      ?? this.root.querySelector<HTMLElement>('.cockpit-content [data-composer-editor]')
      ?? this.root.querySelector<HTMLElement>('.cockpit-content textarea');
    field?.focus();
    if (field?.hasAttribute('data-composer-editor')) {
      const len = readComposerValue(field).length;
      setComposerSelection(field, len, len);
    }
  }
  private async loadSessionDetail(target: CockpitItem): Promise<void> {
    if (this.lifetime.signal.aborted || typeof this.client.cockpitSession !== 'function') return;
    const seq = ++this.sessionDetailSeq;
    try {
      const detail = await this.client.cockpitSession(target.stage.id, this.lifetime.signal, {
        history: 'summary',
        limit: SESSION_ROUNDS_PER_PAGE,
      });
      if (this.lifetime.signal.aborted || seq !== this.sessionDetailSeq || this.selected !== target.workItem.id) return;
      const merged = this.applyPendingConfigLock(this.mergeOlderRoundsIntoItem(detail));
      this.replaceSessionItem(merged);
    } catch {
      // 旧核心或仅模拟 /cockpit 的测试环境可能未提供单会话接口，保持现有状态
    }
  }

  private async loadMoreArchivedSessions(): Promise<void> {
    if (this.loadingMoreArchived || !this.online || this.lifetime.signal.aborted) return;
    const pagination = this.data?.archivedPagination;
    if (!pagination?.hasMore) return;
    this.loadingMoreArchived = true;
    this.render();
    try {
      const offset = pagination.nextOffset ?? pagination.loaded;
      if (typeof this.client.cockpitArchived === 'function') {
        const page = await this.client.cockpitArchived({ limit: 20, offset }, this.lifetime.signal);
        if (this.lifetime.signal.aborted || !this.data) return;
        const existingIds = new Set(this.data.items.map(i => i.workItem.id));
        const appended = page.items.filter(i => !existingIds.has(i.workItem.id));
        this.archivedPageLimit = Math.max(this.archivedPageLimit, offset + page.items.length);
        this.data = {
          ...this.data,
          items: [...this.data.items, ...appended],
          archivedPagination: {
            total: page.total,
            loaded: offset + page.items.length,
            hasMore: page.hasMore,
            ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
          },
        };
      } else {
        this.archivedPageLimit += 20;
        await this.refresh();
      }
    } catch (error) {
      if (!this.lifetime.signal.aborted) this.error = (error as Error).message;
    } finally {
      this.loadingMoreArchived = false;
      this.render();
    }
  }

  private async refresh(): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    if (this.reading) { this.refreshAgain = true; return new Promise<void>(resolve => this.refreshWaiters.push(resolve)); }
    this.reading = true;
    const streamSeqAtStart = this.sessionStreamSeq ?? 0;
    const collabVersionsAtStart = new Map(this.collabStageVersion);
    const prevCollabByStage = new Map(
      (this.data?.items ?? []).map(candidate => [candidate.stage.id, candidate.session.collaboration]),
    );
    try {
      const data = await this.client.cockpit(this.lifetime.signal, {
        history: 'summary',
        limit: SESSION_ROUNDS_PER_PAGE,
        view: 'sidebar',
        ...(this.selected ? { selectedWorkItemId: this.selected } : {}),
        archivedLimit: this.archivedPageLimit,
      });
      if (this.lifetime.signal.aborted) return;
      const streamedStageId = (this.sessionStreamSeq ?? 0) > streamSeqAtStart ? this.sessionStreamStageId : undefined;
      const streamedCurrent = streamedStageId ? this.data?.items.find(candidate => candidate.stage.id === streamedStageId) : undefined;
      const historyKeys = new Set<string>();
      const validWorkItemIds = new Set<string>();
      const validStageIds = new Set<string>();
      data.items = data.items.map(item => {
        validWorkItemIds.add(item.workItem.id);
        validStageIds.add(item.stage.id);
        const key = `${item.workItem.id}:${item.stage.attempts}`;
        historyKeys.add(key);
        // 若本次全量拉取在途期间激活会话已收到更新的 SSE 帧，保留较新的流式 session（含较新 collaboration，不被旧 GET 倒灌）
        const isStreamedNewer = Boolean(streamedCurrent && item.stage.id === streamedCurrent.stage.id && item.stage.attempts === streamedCurrent.stage.attempts);
        let candidate: CockpitItem = isStreamedNewer
          ? {
            ...item,
            session: {
              ...streamedCurrent!.session,
              ...(streamedCurrent!.session.collaboration !== undefined
                ? { collaboration: streamedCurrent!.session.collaboration }
                : item.session.collaboration !== undefined
                  ? { collaboration: item.session.collaboration }
                  : {}),
            },
          }
          : item;
        // 若本次全量拉取在途期间该 stage 发生过本地协作策略变更/确认/回滚，拒绝用旧 GET 覆盖较新的本地协作策略（区分“条目存在且已回滚为 undefined”与“条目缺失”）
        const currentCollabVer = this.collabStageVersion.get(item.stage.id) ?? 0;
        const startCollabVer = collabVersionsAtStart.get(item.stage.id) ?? 0;
        if (currentCollabVer > startCollabVer) {
          const liveItem = this.data?.items.find(c => c.stage.id === item.stage.id);
          const latestLocal = liveItem ? liveItem.session.collaboration : prevCollabByStage.get(item.stage.id);
          if (latestLocal !== undefined) {
            candidate = {
              ...candidate,
              session: {
                ...candidate.session,
                collaboration: candidate.session.collaboration
                  ? this.mergeCollabPolicyUpdate(candidate.session.collaboration, latestLocal)
                  : latestLocal,
              },
            };
          } else {
            const { collaboration: _drop, ...restSession } = candidate.session;
            candidate = { ...candidate, session: restSession };
          }
        }
        const merged = this.applyPendingConfigLock(this.mergeOlderRoundsIntoItem(candidate));
        this.pruneOptimisticInputs?.(merged);
        if (!merged.session.summaryOnly && (merged.workItem.id === this.selected || this.sessionLru?.get(merged.workItem.id))) {
          this.sessionLru?.set(merged);
        }
        return merged;
      });
      const selectedPrefix = this.selected ? `${this.selected}:` : '';
      for (const key of this.loadedOlderRounds.keys()) {
        if (!historyKeys.has(key) || !selectedPrefix || !key.startsWith(selectedPrefix)) this.loadedOlderRounds.delete(key);
      }
      for (const key of this.summaryRounds.keys()) {
        if (!historyKeys.has(key) || !selectedPrefix || !key.startsWith(selectedPrefix)) this.summaryRounds.delete(key);
      }
      if (this.visibleRoundCounts) {
        for (const key of this.visibleRoundCounts.keys()) {
          if (!historyKeys.has(key)) this.visibleRoundCounts.delete(key);
        }
      }
      for (const map of [this.expandedGoalContRounds, this.goalExpanded, this.goalEditing, this.goalBudgetDrafts, this.goalNotices, this.sessionDraftRev] as const) {
        for (const key of map.keys()) if (!validWorkItemIds.has(key)) map.delete(key);
      }
      for (const set of [this.goalConfirmAgyClear, this.goalBusy, this.sessionGoalArmed] as const) {
        for (const key of set) if (!validWorkItemIds.has(key)) set.delete(key);
      }
      for (const key of this.runningRoundStartMs.keys()) {
        const wid = key.slice(0, key.indexOf(':'));
        if (wid && !validWorkItemIds.has(wid)) this.runningRoundStartMs.delete(key);
      }
      for (const key of this.dismissedMissedReviewRounds) {
        const wid = key.slice(0, key.indexOf(':'));
        if (wid && !validWorkItemIds.has(wid)) this.dismissedMissedReviewRounds.delete(key);
      }
      for (const map of [this.collabStageVersion, this.collabLatestSeq] as const) {
        for (const sid of map.keys()) {
          if (!validStageIds.has(sid) && !this.collabPatchInFlight.has(sid)) map.delete(sid);
        }
      }
      for (const sid of this.collabNeedsReconcile) {
        if (!validStageIds.has(sid) && !this.collabPatchInFlight.has(sid)) this.collabNeedsReconcile.delete(sid);
      }
      this.sessionLru?.prune(validWorkItemIds);
      if (this.sessionLogDomCache) {
        for (const key of this.sessionLogDomCache.keys()) {
          if (!validWorkItemIds.has(key)) this.sessionLogDomCache.delete(key);
        }
      }
      // 刚拖好的顺序还没保存完：轮询带回的旧顺序先按本地顺序排，避免侧栏来回跳
      if (this.pendingProjectOrder && data.projects?.length) {
        const order = this.pendingProjectOrder;
        const rank = (id: string) => { const index = order.indexOf(id); return index < 0 ? order.length : index; };
        data.projects = [...data.projects].sort((a, b) => rank(a.id) - rank(b.id));
      }
      this.data = data; this.loadError = '';
      this.syncSkillCatalog?.(data.engines);
      this.notifyWaiting(data);
      this.render();
      this.syncSessionStream?.();
      void this.refreshCoreHealth(false);
    } catch (error) {
      if (!this.lifetime.signal.aborted) { this.loadError = (error as Error).message; this.render(); }
    } finally {
      this.reading = false;
      if (this.refreshAgain) {
        this.refreshAgain = false;
        const waiters = this.refreshWaiters.splice(0);
        void this.refresh().finally(() => { for (const resolve of waiters) resolve(); });
      }
      this.openPendingTerminal();
    }
  }
  private get current(): CockpitItem | undefined { return this.data?.items.find(item => item.workItem.id === this.selected); }
  private get online(): boolean { return this.state.kind === 'live'; }

  private notifyWaiting(snapshot: CockpitSnapshot): void {
    const foreground = typeof document !== 'undefined' && document.visibilityState === 'visible';
    for (const candidate of this.notificationTracker.newCandidates(snapshot)) {
      if (shouldSuppressCockpitNotification(foreground && document.hasFocus(), this.selected, candidate)) continue;
      void sendCockpitNotification(candidate).then(result => {
        if (result === 'denied') this.notificationNotice = '系统通知未获授权，可在 macOS 系统设置中为 Armil 开启。';
        else if (result === 'failed') {
          this.notificationTracker.release(candidate);
          this.notificationNotice = '系统通知发送失败，将在稍后重试。';
        }
        else if (result === 'sent') this.notificationNotice = '';
        this.render();
      });
    }
  }

  private render(): void {
    if (this.lifetime.signal.aborted) return;
    this.streamFastPatchWorkItemId = undefined;
    this.cancelStreamRender();
    if (this.permissionPopover && (!this.online || this.busy
      || (this.permissionPopover === 'session' && (!this.current || !this.canEditSessionControls(this.current))))) this.permissionPopover = null;
    if (this.serviceTierPopover && (!this.online || this.busy
      || (this.serviceTierPopover === 'session' && (!this.current || !this.canEditSessionControls(this.current))))) this.serviceTierPopover = null;
    if (this.agentPopoverOpen && (!this.online || this.busy || !this.data?.available || !this.data.agents.length)) this.agentPopoverOpen = false;
    if (this.projectPopoverOpen && (!this.online || this.busy || !this.data?.available)) this.projectPopoverOpen = false;
    const shell = this.getShellRefs();
    const status = shell?.connection ?? this.root.querySelector<HTMLElement>('[data-cockpit-connection]');
    if (!status) return;
    if (status.dataset.connKind !== this.state.kind) {
      status.dataset.connKind = this.state.kind;
      status.className = `conn conn-${this.state.kind}`;
      status.innerHTML = `<span class="conn-dot" aria-hidden="true"></span><span>${this.online ? '核心已连接' : this.state.kind === 'reconnecting' ? '核心重连中，输入已停用' : this.state.kind === 'unauthorized' ? '需要重新连接' : '连接中…'}</span>`;
    }
    const notificationStatus = shell ? shell.notification : this.root.querySelector<HTMLElement>('[data-cockpit-notification]');
    if (notificationStatus) { notificationStatus.textContent = this.notificationNotice; notificationStatus.hidden = !this.notificationNotice; }
    const counts = this.data?.todayInterventions ?? { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 };
    const todayEl = (shell?.today ?? this.root.querySelector<HTMLElement>('[data-cockpit-today]'))!;
    const todayKey = `${counts.called}:${counts.proactive}:${counts.escape}`;
    if (todayEl.dataset.todayKey !== todayKey) {
      todayEl.dataset.todayKey = todayKey;
      todayEl.innerHTML = `今日　被叫 <b>${counts.called}</b>　主动 <b>${counts.proactive}</b>　逃生 <b>${counts.escape}</b>`;
    }
    this.renderRailState();
    this.renderCoreSyncBanner();
    const nav = (shell?.nav ?? this.root.querySelector<HTMLElement>('[data-cockpit-nav]'))!;
    if (!this.projectDrag) {
      const groups = sessionGroups(this.data?.items ?? []);
      const endedGroup = groups.find(group => group.key === 'ended') ?? { key: 'ended' as const, title: '已归档', items: [] };
      const projectList = cockpitProjects(this.data);
      const projectGroups = groupActiveSessionsByProject(this.data?.items ?? [], projectList);
      const projectLabels = disambiguateProjectNames(projectList);
      const canDragProjects = projectList.length > 1 && this.online && !this.busy;
      const canAddProjects = Boolean(this.data?.available) && this.online && !this.busy && !this.addingProjects;
      const endedItems = endedGroup.items.filter(item => sessionMatchesQuery(item, this.sessionAgentName(item), this.endedQuery, this.sessionProjectName(item)));
      const endedOpen = this.endedOpen || Boolean(this.endedQuery.trim()) || Boolean(this.selected && endedGroup.items.some(item => item.workItem.id === this.selected));
      const navItemSig = (item: CockpitItem, isEnded: boolean) => {
        const agent = this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
        return [
          item.workItem.id,
          item.workItem.title,
          agent?.engine ?? 'claude-code',
          this.sessionAgentName(item),
          isEnded ? this.sessionProjectName(item) : '',
          effectiveSessionWorkspaceMode(item),
          isWorktreePinned(item),
          isEnded ? null : sessionStatusDot(item),
          isEnded ? '' : (item.session.goal?.status ?? ''),
          sessionLabel(item),
          isEnded ? '' : JSON.stringify([
            this.expandedSidebarChildren.has(item.workItem.id),
            (item.session.collaboration?.delegations ?? []).map(d => [d.id, d.task?.revision, d.deliveredToParent, d.status, d.title, d.targetAgentId, d.readonlyBreachFiles?.length ?? 0]),
          ]),
        ];
      };
      const navKey = JSON.stringify([
        this.online,
        this.busy,
        this.addingProjects,
        Boolean(this.data?.available),
        this.endedQuery,
        endedOpen,
        this.loadingMoreArchived,
        this.data?.archivedPagination?.total ?? -1,
        this.data?.archivedPagination?.hasMore ?? false,
        this.projectNotice ? `${this.projectNotice.tone}:${this.projectNotice.text}` : '',
        [...this.collapsedProjects].sort(),
        projectList.length,
        projectGroups.map(project => {
          const config = projectList.find(candidate => candidate.id === project.id);
          return [
            project.id,
            projectLabels.get(project.id) ?? project.name,
            config?.pathExists !== false,
            config?.workspaceDir ?? '',
            config?.legacyCleanupCount ?? 0,
            project.items.map(item => navItemSig(item, false)),
          ];
        }),
        endedGroup.items.length,
        endedItems.map(item => navItemSig(item, true)),
      ]);
      if (nav.dataset.navKey !== navKey) {
        nav.dataset.navKey = navKey;
        const activeSearch = nav.querySelector<HTMLInputElement>('[data-ended-search]');
        const restoreSearchFocus = activeSearch === document.activeElement;
        const searchSelection = activeSearch?.selectionStart ?? 0;
        const activeScrollTop = nav.querySelector<HTMLElement>('.cockpit-nav-active')?.scrollTop ?? 0;
        const archiveScrollTop = nav.querySelector<HTMLElement>('.cockpit-archive-body')?.scrollTop ?? 0;
        const renderSessionButton = (item: CockpitItem, isEnded = false) => {
          const agent = this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
          const agentName = this.sessionAgentName(item);
          const engine = agent?.engine ?? 'claude-code';
          const dotTone = isEnded ? null : sessionStatusDot(item);
          // 已归档抽屉不按项目分组，多项目时在行尾标出项目
          const endedProject = isEnded ? this.sessionProjectName(item) : undefined;
          const statusText = sessionLabel(item);
          const isContextTarget = this.contextMenu?.workItemId === item.workItem.id;
          const wsMode = effectiveSessionWorkspaceMode(item);
          const pinned = isWorktreePinned(item);
          const wsTag = wsMode === 'worktree' ? 'Worktree' : '本地';
          const goalStatus = !isEnded ? item.session.goal?.status : undefined;
          const showGoalBadge = Boolean(goalStatus && goalStatus !== 'complete');
          const goalBadgeTone = goalStatus === 'active' ? 'active' : goalStatus === 'paused' || goalStatus === 'cancelling' ? 'muted' : 'attention';
          const goalTitle = showGoalBadge ? `${goalStatusLabel(goalStatus!)}：${item.session.goal!.objective}` : '';
          const tip = `${item.workItem.title} · #${callsign(item.workItem.id)}${endedProject ? ` · ${endedProject}` : ''} · ${agentName} · ${wsTag}${pinned ? ' · 已锁定' : ''}${showGoalBadge ? ` · ${goalStatusLabel(goalStatus!)}` : ''} · ${statusText}`;
          const goalHtml = showGoalBadge ? `<span class="cockpit-session-goal is-${goalBadgeTone}" data-sidebar-goal-badge="${esc(goalStatus!)}" aria-label="${esc(goalStatusLabel(goalStatus!))}" title="${esc(goalTitle)}">${GOAL_ICONS.goalTiny}</span>` : '';
          const pinHtml = pinned ? `<span class="cockpit-session-pin" data-session-pinned-icon aria-label="已锁定（不自动清理）" title="已锁定（不自动清理）">${WORKTREE_PIN_BADGE_ICON}</span>` : '';
          const wsHtml = wsMode === 'worktree' ? `<span class="cockpit-session-ws is-worktree" aria-label="独立 Worktree" title="独立 Worktree">${WORKTREE_BADGE_ICON}</span>` : '';
          const dotHtml = dotTone ? `<span class="cockpit-session-dot is-${dotTone}" role="img" aria-label="${esc(statusText)}" title="${esc(statusText)}"></span>` : '';
          const btnHtml = `<button class="cockpit-session${this.selected === item.workItem.id ? ' is-selected' : ''}${isContextTarget ? ' is-context-target' : ''}" data-session="${esc(item.workItem.id)}" data-session-ws="${wsMode}"${pinned ? ' data-session-pinned="true"' : ''}${dotTone ? ` data-session-dot="${dotTone}"` : ''} aria-current="${this.selected === item.workItem.id ? 'true' : 'false'}" title="${esc(tip)}"><span class="cockpit-session-icon ${agentEngineClass(engine)}" aria-hidden="true">${agentEngineIcon(engine)}</span><span class="cockpit-session-title">${esc(item.workItem.title)}</span>${endedProject ? `<span class="cockpit-session-project" title="项目：${esc(endedProject)}">${esc(endedProject)}</span>` : ''}${goalHtml}${pinHtml}${wsHtml}${dotHtml}</button>`;
          // 方案 B：左侧会话栏保持纯净，不再嵌套子任务行（子任务运行/等我态由主会话行尾状态点自然透传，入口统一收束到顶栏右上角总览浮层）
          return btnHtml;
        };
        const projectGroupsHtml = projectGroups.map(project => {
          const collapsed = this.collapsedProjects.has(project.id);
          const config = projectList.find(candidate => candidate.id === project.id);
          const label = projectLabels.get(project.id) ?? project.name;
          const missing = config?.pathExists === false;
          const projectTip = config ? projectRowTooltip(config, label) : project.name;
          const legacyCount = config?.legacyCleanupCount ?? 0;
          const legacyBadge = legacyCount > 0
            ? `<span class="cockpit-project-legacy-badge" data-project-legacy-count="${legacyCount}" title="有 ${legacyCount} 个可安全清理的遗留 Worktree 或分支">${legacyCount}</span>`
            : '';
          // 目录不在了：不给「在此新建」，只留 ⋯（之后由它提供重新定位与移除）
          const addBtn = missing ? '' : `<button type="button" class="cockpit-project-add" data-project-new="${esc(project.id)}" aria-label="在 ${esc(label)} 新建会话" title="在此项目新建会话"><svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><path d="M7 2.5v9M2.5 7h9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button>`;
          const moreBtn = `<button type="button" class="cockpit-project-more${this.projectMenu?.projectId === project.id ? ' is-open' : ''}${legacyCount > 0 ? ' has-legacy' : ''}" data-project-menu-toggle="${esc(project.id)}" data-project-menu-name="${esc(label)}" aria-label="${esc(label)} 项目操作" title="项目操作">${legacyBadge}<span aria-hidden="true">⋯</span></button>`;
          // 多项目时空项目只占一行；只有一个项目时保留起步说明
          const bodyHtml = project.items.length
            ? `<div class="cockpit-project-sessions">${project.items.map(item => renderSessionButton(item, false)).join('')}</div>`
            : projectList.length > 1
              ? ''
              : '<div class="cockpit-project-sessions"><div class="cockpit-nav-empty"><p>没有进行中的会话</p><p class="setup-note">在右侧直接开始新会话，运行中与待处理条目会汇总在这里。</p></div></div>';
          const folderIcon = project.items.length && !collapsed ? RAIL_ICONS.folderOpen : RAIL_ICONS.folder;
          const collapsedCount = project.items.length && collapsed
            ? `<span class="cockpit-project-count n" aria-label="${project.items.length} 个进行中会话">${project.items.length}</span>`
            : '';
          const missingTag = missing ? '<span class="cockpit-project-missing">目录不存在</span>' : '';
          const rowClass = `cockpit-project-row${missing ? ' is-missing' : ''}${this.flashProjectId === project.id ? ' is-flash' : ''}${this.projectMenu?.projectId === project.id ? ' is-menu-open' : ''}`;
          const drag = canDragProjects && config ? ` draggable="true" data-project-drag="${esc(project.id)}" aria-keyshortcuts="Alt+Shift+ArrowUp Alt+Shift+ArrowDown"` : '';
          return `<details class="cockpit-project-group${project.items.length ? '' : ' is-empty'}" data-project-group="${esc(project.id)}"${missing ? ' data-project-missing="true"' : ''}${collapsed ? '' : ' open'}><summary class="${rowClass}" title="${esc(projectTip)}"${drag}><span class="cockpit-project-chevron" aria-hidden="true">${RAIL_ICONS.chevronRight}</span><span class="cockpit-project-folder" aria-hidden="true">${folderIcon}</span><span class="cockpit-project-name">${esc(label)}</span>${collapsedCount}${missingTag}<span class="cockpit-project-actions">${addBtn}${moreBtn}</span></summary>${bodyHtml}</details>`;
        }).join('');
        const addProjectBtn = this.data?.available
          ? `<button type="button" class="cockpit-projects-add" data-add-project aria-label="添加本地项目" aria-keyshortcuts="Shift+Meta+O" title="添加本地项目（⇧⌘O）"${canAddProjects ? '' : ' disabled'}><svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><path d="M7 2.5v9M2.5 7h9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></button>`
          : '';
        const noticeHtml = this.projectNotice
          ? `<p class="cockpit-projects-notice${this.projectNotice.tone === 'error' ? ' is-error' : ''}" data-project-notice role="${this.projectNotice.tone === 'error' ? 'alert' : 'status'}">${esc(this.projectNotice.text)}</p>`
          : '';
        const noProjectsHtml = this.data?.available && !projectGroups.length
          ? `<div class="cockpit-projects-empty" data-projects-empty><p>还没有项目</p><button type="button" class="btn-line" data-add-project${canAddProjects ? '' : ' disabled'}>选择本地文件夹</button></div>`
          : '';
        const activeHtml = `<div class="cockpit-projects-label"><span>项目</span>${addProjectBtn}</div>${noticeHtml}${noProjectsHtml}${projectGroupsHtml}`;
        const archivedTotal = this.data?.archivedPagination?.total ?? endedGroup.items.length;
        const loadMoreArchivedHtml = this.data?.archivedPagination?.hasMore
          ? `<button type="button" class="btn-line cockpit-archive-more" data-archived-load-more${this.loadingMoreArchived || !this.online ? ' disabled' : ''}>${this.loadingMoreArchived ? '加载中…' : `加载更多已归档（${endedGroup.items.length}/${archivedTotal}）`}</button>`
          : '';
        const archiveHtml = `<details class="cockpit-group is-ended cockpit-archive" data-ended-drawer${endedOpen ? ' open' : ''}><summary class="cockpit-archive-toggle"><svg class="cockpit-archive-chevron" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4 2.5L8 6L4 9.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="cockpit-archive-icon" aria-hidden="true">${RAIL_ICONS.archive}</span><span>已归档</span><span class="n">${archivedTotal}</span></summary><div class="cockpit-archive-body"><label class="cockpit-ended-search"><span class="sr">搜索已归档会话</span><input data-ended-search type="search" value="${esc(this.endedQuery)}" placeholder="${projectList.length > 1 ? '搜索标题、Agent 或项目…' : '搜索已归档会话…'}" aria-label="搜索已归档会话"></label>${endedItems.map(item => renderSessionButton(item, true)).join('') || `<p class="cockpit-group-empty">${this.endedQuery ? '没有匹配的会话' : '归档或验收后的会话留在这里'}</p>`}${loadMoreArchivedHtml}</div></details>`;
        const navHead = `<div class="cockpit-nav-head"><button class="cockpit-nav-new${!this.selected ? ' is-selected' : ''}" type="button" data-new-session><svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><path d="M7 2.5v9M2.5 7h9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg><span>新建会话</span><kbd>⌘N</kbd></button><button class="cockpit-nav-jump" type="button" data-jump aria-label="跳转会话" title="跳转会话 (⌘K)"><svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M9.2 9.2L12.2 12.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button></div>`;
        nav.innerHTML = `${navHead}<div class="cockpit-nav-active">${activeHtml}</div>${archiveHtml}`;
        this.lastNavSelectedId = this.selected;
        this.lastProjectMenuHighlight = this.projectMenu?.projectId ?? '';
        this.lastFlashProjectId = this.flashProjectId ?? '';
        const activeBox = nav.querySelector<HTMLElement>('.cockpit-nav-active');
        if (activeBox) activeBox.scrollTop = activeScrollTop;
        const archiveBox = nav.querySelector<HTMLElement>('.cockpit-archive-body');
        if (archiveBox) archiveBox.scrollTop = archiveScrollTop;
        if (restoreSearchFocus) {
          const input = nav.querySelector<HTMLInputElement>('[data-ended-search]');
          input?.focus({ preventScroll: true });
          input?.setSelectionRange(searchSelection, searchSelection);
        }
      } else {
        this.syncNavTransientState(nav);
      }
    }
    if (!this.selected) { this.stopRunningClockTimer(); this.renderNew(); }
    else if (this.current) this.renderSession(this.current);
    else {
      this.stopRunningClockTimer();
      this.sessionRefs = undefined;
      (shell?.content ?? this.root.querySelector<HTMLElement>('[data-cockpit-content]'))!.innerHTML = '<div class="cockpit-new"><h1>找不到这个会话</h1><button class="btn-line" data-new-session>新建会话</button></div>';
    }
    const sessionRefs = this.getSessionRefs();
    const feedback = sessionRefs ? sessionRefs.feedback : this.root.querySelector<HTMLElement>('[data-cockpit-feedback]');
    if (feedback) { feedback.textContent = this.error || this.loadError; feedback.hidden = !(this.error || this.loadError); }
    if (this.activeView === 'skills') { this.stopRunningClockTimer(); this.skillsCtrl?.render(); }
    else if (this.activeView === 'engines') { this.stopRunningClockTimer(); this.enginesCtrl?.render(); }
    this.renderContextMenu();
    this.renderProjectMenu();
    this.renderConfirmDialog();
  }

  /** O(1) 原地切换侧栏选中态、右键高亮、项目菜单展开态与闪烁态，切会话绝不整树重建 nav.innerHTML */
  private syncNavTransientState(nav: HTMLElement): void {
    const nextSelected = this.selected;
    if (this.lastNavSelectedId !== nextSelected) {
      const prevSelected = this.lastNavSelectedId;
      this.lastNavSelectedId = nextSelected;
      const newBtn = nav.querySelector<HTMLElement>('[data-new-session]');
      if (newBtn) newBtn.classList.toggle('is-selected', !nextSelected);
      for (const btn of nav.querySelectorAll<HTMLElement>('[data-session]')) {
        const sid = btn.dataset.session;
        if (sid === prevSelected || (sid !== nextSelected && btn.classList.contains('is-selected'))) {
          btn.classList.remove('is-selected');
          btn.setAttribute('aria-current', 'false');
        }
        if (nextSelected && sid === nextSelected) {
          btn.classList.add('is-selected');
          btn.setAttribute('aria-current', 'true');
        }
      }
    }
    const nextFlash = this.flashProjectId ?? '';
    if (this.lastFlashProjectId !== nextFlash) {
      this.lastFlashProjectId = nextFlash;
      for (const group of nav.querySelectorAll<HTMLElement>('[data-project-group]')) {
        const row = group.firstElementChild as HTMLElement | null;
        if (row) row.classList.toggle('is-flash', Boolean(nextFlash && group.dataset.projectGroup === nextFlash));
      }
    }
    this.syncContextTargetHighlight();
    this.syncProjectMenuToggleHighlight();
  }

  private applyTheme(value: 'system' | 'light' | 'dark'): void {
    this.currentTheme = value;
    rememberTheme(value);
    document.documentElement.dataset.theme = value;
    const select = this.root.querySelector<HTMLSelectElement>('[data-cockpit-theme]');
    if (select && select.value !== value) select.value = value;
    this.editorHost?.update({ dark: this.isDarkTheme() });
    this.diffHost?.update({ dark: this.isDarkTheme() });
  }

  private computeProcessSummaryText(): string {
    const liveItems = (this.data?.items ?? []).filter(item => !isArchivedSession(item) && item.stage.status === 'claimed');
    const liveIdleCount = liveItems.filter(item => item.session.state !== 'running' && !item.session.pendingInputs.length).length;
    const hibernatedCount = (this.data?.items ?? []).filter(item => !isArchivedSession(item) && Boolean(item.session.hibernated)).length;
    if (liveItems.length) {
      return `常驻 ${liveItems.length}${liveIdleCount ? `（空闲 ${liveIdleCount}）` : ''}${hibernatedCount ? ` · 休眠 ${hibernatedCount}` : ''}`;
    }
    return hibernatedCount ? `无常驻 · 已休眠 ${hibernatedCount}` : '无常驻进程';
  }

  private renderRailState(_forceEnginesPanel = false): void {
    const shell = this.getShellRefs();
    const inSkills = this.activeView === 'skills';
    const inEngines = this.activeView === 'engines';
    const inSubView = inSkills || inEngines;
    const body = shell ? shell.body : this.root.querySelector<HTMLElement>('[data-cockpit-body]');
    const prevNavCollapsed = body?.classList.contains('is-nav-collapsed') ?? false;
    if (body) {
      body.classList.toggle('is-skills-view', inSkills);
      body.classList.toggle('is-engines-view', inEngines);
      body.classList.toggle('is-nav-collapsed', !inSubView && this.navCollapsed);
    }
    if (body && body.classList.contains('is-nav-collapsed') !== prevNavCollapsed && this.hasOpenPositionedPopover()) {
      this.schedulePopoverReposition();
    }
    const skillsHost = shell ? shell.skillsHost : this.root.querySelector<HTMLElement>('[data-cockpit-skills-host]');
    if (skillsHost) skillsHost.hidden = !inSkills;
    const enginesHost = shell ? shell.enginesHost : this.root.querySelector<HTMLElement>('[data-cockpit-engines-host]');
    if (enginesHost) enginesHost.hidden = !inEngines;
    const navBtn = shell ? shell.navBtn : this.root.querySelector<HTMLButtonElement>('[data-rail-toggle-nav]');
    if (navBtn) {
      navBtn.setAttribute('aria-pressed', String(!inSubView && !this.navCollapsed));
      navBtn.classList.toggle('is-active', !inSubView && !this.navCollapsed);
    }
    const navTip = shell ? shell.navTip : this.root.querySelector<HTMLElement>('[data-rail-nav-tip]');
    if (navTip) {
      navTip.textContent = inSubView ? '返回驾驶舱会话' : this.navCollapsed ? '驾驶舱会话 · 展开列表' : '驾驶舱会话 · 收起列表';
    }

    const engines = this.data?.engines ?? [];
    const totalSkills = engines.reduce((sum, item) => sum + (item.skillCount ?? 0), 0);
    const totalSkillErrors = engines.reduce((sum, item) => sum + (item.skillErrorCount ?? 0), 0)
      || (this.skillsCtrl?.diagnosticCount() ?? 0);
    const skillsBtn = shell ? shell.skillsBtn : this.root.querySelector<HTMLButtonElement>('[data-rail-skills]');
    if (skillsBtn) {
      skillsBtn.classList.toggle('is-active', inSkills);
      skillsBtn.classList.toggle('has-alert', totalSkillErrors > 0);
      skillsBtn.setAttribute('aria-pressed', String(inSkills));
    }
    const skillsBadge = shell ? shell.skillsBadge : this.root.querySelector<HTMLElement>('[data-rail-skills-badge]');
    if (skillsBadge) {
      skillsBadge.classList.toggle('is-stop', totalSkillErrors > 0);
      skillsBadge.hidden = totalSkillErrors === 0;
    }
    const skillsTip = shell ? shell.skillsTip : this.root.querySelector<HTMLElement>('[data-rail-skills-tip]');
    if (skillsTip) {
      skillsTip.textContent = totalSkillErrors > 0
        ? `技能管理 · ${totalSkillErrors} 条诊断`
        : totalSkills > 0 ? `技能管理 · ${totalSkills}` : '技能管理';
    }
    const alertCount = engines.filter(engine => Boolean(engine.lastRuntimeAlert || engine.error)).length;
    const enabledEngineCount = engines.filter(engine => engine.enabled !== false).length;

    const enginesToggle = shell ? shell.enginesToggle : this.root.querySelector<HTMLButtonElement>('[data-rail-engines]');
    if (enginesToggle) {
      enginesToggle.classList.toggle('has-alert', alertCount > 0);
      enginesToggle.classList.toggle('is-active', inEngines);
      enginesToggle.setAttribute('aria-pressed', String(inEngines));
    }
    const enginesBadge = shell ? shell.enginesBadge : this.root.querySelector<HTMLElement>('[data-rail-engines-badge]');
    if (enginesBadge) {
      enginesBadge.classList.toggle('is-stop', alertCount > 0);
      enginesBadge.classList.toggle('is-run', alertCount === 0 && engines.length > 0);
      enginesBadge.hidden = !engines.length && alertCount === 0;
    }
    const enginesTip = shell ? shell.enginesTip : this.root.querySelector<HTMLElement>('[data-rail-engines-tip]');
    if (enginesTip) {
      enginesTip.textContent = alertCount > 0
        ? `Agent 接入中心 · ${alertCount} 个告警`
        : enabledEngineCount > 0
          ? `Agent 接入中心 · ${enabledEngineCount} 个已启用`
          : 'Agent 接入中心';
    }
    if (inEngines) {
      this.enginesCtrl?.render();
    }

    const themeToggle = shell ? shell.themeToggle : this.root.querySelector<HTMLButtonElement>('[data-rail-popover-toggle="theme"]');
    if (themeToggle) {
      themeToggle.classList.toggle('is-open', this.railPopover === 'theme');
      themeToggle.setAttribute('aria-expanded', String(this.railPopover === 'theme'));
    }
    const themeIcon = shell ? shell.themeIcon : this.root.querySelector<HTMLElement>('[data-rail-theme-icon]');
    if (themeIcon && themeIcon.dataset.theme !== this.currentTheme) {
      themeIcon.dataset.theme = this.currentTheme;
      themeIcon.innerHTML = this.currentTheme === 'light' ? RAIL_ICONS.sun : this.currentTheme === 'dark' ? RAIL_ICONS.moon : RAIL_ICONS.system;
    }
    const themeTip = shell ? shell.themeTip : this.root.querySelector<HTMLElement>('[data-rail-theme-tip]');
    if (themeTip) themeTip.textContent = `外观 · ${this.currentTheme === 'light' ? '白天' : this.currentTheme === 'dark' ? '夜间' : '跟随系统'}`;
    for (const choice of ['system', 'light', 'dark'] as const) {
      const check = shell ? shell.themeChecks[choice] : this.root.querySelector<HTMLElement>(`[data-theme-check="${choice}"]`);
      if (check) check.textContent = this.currentTheme === choice ? '✓' : '';
    }
    const themePanel = shell ? shell.themePanel : this.root.querySelector<HTMLElement>('[data-rail-popover="theme"]');
    if (themePanel) themePanel.hidden = this.railPopover !== 'theme';

    const syncState = this.currentCoreSyncState();
    const coreToggle = shell ? shell.coreToggle : this.root.querySelector<HTMLButtonElement>('[data-rail-popover-toggle="core"]');
    if (coreToggle) {
      coreToggle.classList.toggle('is-open', this.railPopover === 'core');
      coreToggle.classList.toggle('has-alert', !this.online && this.state.kind !== 'connecting');
      coreToggle.setAttribute('aria-expanded', String(this.railPopover === 'core'));
    }
    const coreBadge = shell ? shell.coreBadge : this.root.querySelector<HTMLElement>('[data-rail-core-badge]');
    if (coreBadge) {
      const hasSyncWarn = this.online && !this.coreRestarting && syncState.showBanner;
      coreBadge.classList.toggle('is-run', this.online && !hasSyncWarn && !this.coreRestarting);
      coreBadge.classList.toggle('is-warn', hasSyncWarn || this.coreRestarting);
      coreBadge.classList.toggle('is-stop', !this.online && !this.coreRestarting && this.state.kind !== 'connecting');
    }
    const counts = this.data?.todayInterventions ?? { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 };
    const totalInterventions = counts.called + counts.proactive + counts.escape;
    const coreTip = shell ? shell.coreTip : this.root.querySelector<HTMLElement>('[data-rail-core-tip]');
    if (coreTip) {
      coreTip.textContent = this.coreRestarting
        ? '核心重启中…'
        : this.online
          ? (syncState.showBanner ? `本机核心 · 建议重启生效 · 今日介入 ${totalInterventions}` : `本机核心 · 已连接 · 今日介入 ${totalInterventions}`)
          : '核心重连中';
    }
    const coreVersionEl = shell ? shell.coreVersion : this.root.querySelector<HTMLElement>('[data-cockpit-core-version]');
    if (coreVersionEl) {
      const versionNote = syncState.reason === 'desktop_outdated'
        ? `${syncState.metaLabel} · ${syncState.message}`
        : syncState.metaLabel;
      coreVersionEl.textContent = versionNote;
      coreVersionEl.hidden = !versionNote;
    }
    const restartBtn = shell ? shell.restartCoreBtn : this.root.querySelector<HTMLButtonElement>('[data-restart-core]');
    if (restartBtn) {
      restartBtn.disabled = this.coreRestarting;
    }
    const restartMeta = shell ? shell.restartCoreMeta : this.root.querySelector<HTMLElement>('[data-restart-core-meta]');
    if (restartMeta) {
      restartMeta.textContent = this.coreRestarting
        ? '重启中…'
        : syncState.showBanner
          ? '待更新'
          : this.coreHealth?.runtime
            ? `v${this.coreHealth.runtime.coreVersion}`
            : '';
    }
    const corePanel = shell ? shell.corePanel : this.root.querySelector<HTMLElement>('[data-rail-popover="core"]');
    if (corePanel) corePanel.hidden = this.railPopover !== 'core';
  }

  private isLegacyCollabCore(): boolean {
    return this.legacyCollabFallbackHit || Boolean(this.coreHealth && this.coreHealth.capabilities?.collaborationV2 !== true);
  }

  private currentCoreSyncState(): CoreSyncState {
    return evaluateCoreSyncState(
      this.coreHealth,
      this.timing.expectedCoreVersion ?? DESKTOP_EXPECTED_CORE,
      { legacyCollabFallbackHit: this.legacyCollabFallbackHit },
    );
  }

  private async refreshCoreHealth(force = false): Promise<void> {
    if (this.lifetime.signal.aborted || this.coreRestarting || this.coreHealthInFlight) return;
    if (typeof this.client.healthInfo !== 'function') return;
    const interval = this.timing.coreHealthIntervalMs ?? 30_000;
    const now = Date.now();
    if (!force && this.lastCoreHealthAt > 0 && now - this.lastCoreHealthAt < interval) return;
    this.coreHealthInFlight = true;
    try {
      const health = await this.client.healthInfo();
      if (this.lifetime.signal.aborted || this.coreRestarting) return;
      this.lastCoreHealthAt = Date.now();
      if (health) {
        const prevLegacy = this.isLegacyCollabCore();
        const prevV3 = this.supportsCollaborationV3();
        this.coreHealth = health;
        if (health.capabilities?.collaborationV2 === true && health.runtime) {
          this.legacyCollabFallbackHit = false;
        }
        this.renderRailState();
        this.renderCoreSyncBanner();
        if (prevLegacy !== this.isLegacyCollabCore() || prevV3 !== this.supportsCollaborationV3()) {
          if (this.current) this.renderSession(this.current);
          else this.syncNewCollabControl();
        }
      }
    } catch {
      // 网络暂不可用时不覆盖旧态，由主连接状态提示
    } finally {
      this.coreHealthInFlight = false;
    }
  }

  private listLocalRunningSessionsForRestart(): CoreRestartRunningSession[] {
    const running: CoreRestartRunningSession[] = [];
    for (const item of this.data?.items ?? []) {
      if (isArchivedSession(item)) continue;
      const activeDelegations = (item.session.collaboration?.delegations ?? []).filter(d => isActiveDelegationStatus(d.status)).length;
      if (item.session.state === 'running' || activeDelegations > 0) {
        running.push({
          workItemId: item.workItem.id,
          title: item.workItem.title,
          agentId: item.stage.agentId ?? item.workItem.requestedAgents?.develop ?? '',
          ...(activeDelegations > 0 ? { activeDelegations } : {}),
        });
      }
    }
    return running;
  }

  private renderCoreSyncBanner(): void {
    const shell = this.getShellRefs();
    const banner = shell ? shell.coreSyncBanner : this.root.querySelector<HTMLElement>('[data-core-sync-banner]');
    if (!banner) return;
    const syncState = this.currentCoreSyncState();
    let mode: 'hidden' | 'restarting' | 'confirm' | 'notice' | 'sync' = 'hidden';
    if (this.coreRestarting) mode = 'restarting';
    else if (this.coreRestartInlineConfirm) mode = 'confirm';
    else if (this.coreRestartBannerNotice) mode = 'notice';
    else if (syncState.showBanner && syncState.dismissKey !== this.coreSyncDismissedKey) mode = 'sync';

    const renderKey = JSON.stringify([
      mode,
      this.coreRestartPhase,
      this.coreRestartInlineConfirm,
      this.coreRestartBannerNotice,
      syncState.reason,
      syncState.message,
      syncState.dismissKey,
    ]);
    if (banner.dataset.renderKey === renderKey) return;
    banner.dataset.renderKey = renderKey;

    if (mode === 'hidden') {
      banner.hidden = true;
      banner.className = 'cockpit-core-banner';
      banner.innerHTML = '';
      return;
    }

    banner.hidden = false;
    if (mode === 'restarting') {
      banner.className = 'cockpit-core-banner is-restarting';
      const label = this.coreRestartPhase === 'fallback_launchd'
        ? '正在通过本机服务触发核心重启…'
        : '核心重启中，正在等待新进程就绪并自动重连…';
      banner.innerHTML = `<div class="cockpit-core-banner-main"><span class="cockpit-core-banner-dot is-pulse" aria-hidden="true"></span><span class="cockpit-core-banner-text">${esc(label)}</span></div>`;
      return;
    }

    if (mode === 'confirm' && this.coreRestartInlineConfirm) {
      const { runningSessions, message } = this.coreRestartInlineConfirm;
      const count = runningSessions.length;
      const preview = runningSessions.slice(0, 2).map(s => `「${s.title}」`).join('、');
      const detail = count > 0
        ? `当前有 ${count} 个会话正在执行${preview ? `（${preview}${count > 2 ? ' 等' : ''}）` : ''}，独立 relay 会尽量接回，但正在输出的一轮可能中断。`
        : message;
      banner.className = 'cockpit-core-banner is-confirm';
      banner.innerHTML = `<div class="cockpit-core-banner-main">
        <span class="cockpit-core-banner-dot is-warn" aria-hidden="true"></span>
        <span class="cockpit-core-banner-text">${esc(detail)}</span>
      </div>
      <div class="cockpit-core-banner-actions">
        <button type="button" class="cockpit-core-banner-btn is-primary" data-core-restart-confirm-force>立即重启核心</button>
        <button type="button" class="cockpit-core-banner-btn" data-core-restart-cancel>稍后再说</button>
      </div>`;
      return;
    }

    if (mode === 'notice' && this.coreRestartBannerNotice) {
      const { tone, message, command, canRetry } = this.coreRestartBannerNotice;
      banner.className = `cockpit-core-banner is-${tone}`;
      const cmdHtml = command
        ? `<code class="cockpit-core-banner-cmd">${esc(command)}</code><button type="button" class="cockpit-core-banner-btn" data-copy-restart-cmd="${esc(command)}">复制命令</button>`
        : '';
      const retryHtml = canRetry
        ? '<button type="button" class="cockpit-core-banner-btn is-primary" data-restart-core>重试重启</button>'
        : '';
      banner.innerHTML = `<div class="cockpit-core-banner-main">
        <span class="cockpit-core-banner-dot is-${tone}" aria-hidden="true"></span>
        <span class="cockpit-core-banner-text">${esc(message)}</span>
      </div>
      <div class="cockpit-core-banner-actions">
        ${cmdHtml}${retryHtml}
        <button type="button" class="cockpit-core-banner-close" data-core-notice-dismiss aria-label="关闭提示">×</button>
      </div>`;
      return;
    }

    banner.className = 'cockpit-core-banner is-warn';
    banner.innerHTML = `<div class="cockpit-core-banner-main">
      <span class="cockpit-core-banner-dot is-warn" aria-hidden="true"></span>
      <span class="cockpit-core-banner-text">${esc(syncState.message)}</span>
    </div>
    <div class="cockpit-core-banner-actions">
      <button type="button" class="cockpit-core-banner-btn is-primary" data-restart-core>重启核心</button>
      <button type="button" class="cockpit-core-banner-close" data-core-sync-dismiss aria-label="暂时忽略">×</button>
    </div>`;
  }

  private async requestCoreRestart(force = false): Promise<void> {
    if (this.coreRestarting || this.lifetime.signal.aborted) return;
    if (this.railPopover === 'core') {
      this.railPopover = null;
      this.renderRailState();
    }
    if (!force) {
      const runningLocal = this.listLocalRunningSessionsForRestart();
      if (runningLocal.length > 0) {
        this.coreRestartBannerNotice = undefined;
        this.coreRestartInlineConfirm = {
          runningSessions: runningLocal,
          message: `当前有 ${runningLocal.length} 个会话正在执行中，确认要立即重启核心吗？`,
        };
        this.renderCoreSyncBanner();
        return;
      }
    }
    clearTimeout(this.coreRestartNoticeTimer);
    this.coreRestartNoticeTimer = undefined;
    this.coreRestartInlineConfirm = undefined;
    this.coreRestartBannerNotice = undefined;
    this.coreRestarting = true;
    this.coreRestartPhase = 'requesting';
    this.renderRailState();
    this.renderCoreSyncBanner();

    const result = await restartAndWaitForCore({
      client: this.client,
      force,
      reason: 'DESKTOP_COCKPIT_RESTART',
      previousHealth: this.coreHealth,
      signal: this.lifetime.signal,
      ...(this.timing.coreRestartPollIntervalMs !== undefined ? { pollIntervalMs: this.timing.coreRestartPollIntervalMs } : {}),
      ...(this.timing.coreRestartTimeoutMs !== undefined ? { timeoutMs: this.timing.coreRestartTimeoutMs } : {}),
      ...(this.timing.isTauriRuntime ? { isTauri: this.timing.isTauriRuntime } : {}),
      ...(this.timing.invokeLaunchdRestart ? { invokeLaunchdFallback: this.timing.invokeLaunchdRestart } : {}),
      onPhase: phase => {
        if (this.lifetime.signal.aborted) return;
        this.coreRestartPhase = phase;
        this.renderCoreSyncBanner();
      },
    });
    if (this.lifetime.signal.aborted) return;

    this.coreRestarting = false;
    this.coreRestartPhase = 'idle';

    if (result.outcome === 'restarted') {
      this.coreHealth = result.health;
      this.lastCoreHealthAt = Date.now();
      this.legacyCollabFallbackHit = false;
      this.coreSyncDismissedKey = '';
      this.coreRestartBannerNotice = { tone: 'ok', message: '核心已重启并就绪' };
      this.renderRailState();
      this.renderCoreSyncBanner();
      this.stopSessionStream();
      await this.refresh();
      this.syncSessionStream();
      this.coreRestartNoticeTimer = setTimeout(() => {
        if (this.coreRestartBannerNotice?.tone === 'ok') {
          this.coreRestartBannerNotice = undefined;
          this.renderCoreSyncBanner();
        }
      }, 5_000);
      return;
    }

    if (result.outcome === 'active_sessions') {
      this.coreRestartInlineConfirm = {
        runningSessions: result.runningSessions,
        message: result.message,
      };
    } else if (result.outcome === 'manual_managed') {
      this.coreRestartBannerNotice = {
        tone: 'warn',
        message: result.message,
        command: result.command,
      };
    } else if (result.outcome === 'remote_legacy') {
      this.coreRestartBannerNotice = {
        tone: 'warn',
        message: result.message,
      };
    } else if (result.outcome === 'timeout' || result.outcome === 'error') {
      this.coreRestartBannerNotice = {
        tone: 'error',
        message: result.message,
        canRetry: true,
      };
    }
    this.renderRailState();
    this.renderCoreSyncBanner();
  }

  private isEngineStaleForLazyRefresh(status: CockpitEngineStatus, nowMs = Date.now()): boolean {
    if (status.enabled === false || status.refreshing) return false;
    const maxAgeMs = this.timing.engineLazyRefreshMaxAgeMs ?? ENGINE_LAZY_REFRESH_MAX_AGE_MS;
    if (!status.probedAt || status.error) return true;
    const probedMs = Date.parse(status.probedAt);
    if (!Number.isFinite(probedMs)) return true;
    return nowMs - probedMs >= maxAgeMs;
  }

  private maybeLazyRefreshEngines(): void {
    if (!this.online || this.enginesRefreshing) return;
    const engines = this.data?.engines ?? [];
    if (!engines.length || engines.some(item => Boolean(item.refreshing))) return;
    const now = Date.now();
    const cooldownMs = this.timing.engineLazyRefreshCooldownMs ?? ENGINE_LAZY_REFRESH_COOLDOWN_MS;
    if (this.lastLazyEngineRefreshAt > 0 && now - this.lastLazyEngineRefreshAt < cooldownMs) return;
    const staleEngines = engines.filter(item => this.isEngineStaleForLazyRefresh(item, now));
    if (!staleEngines.length) return;
    this.lastLazyEngineRefreshAt = now;
    const maxAgeMs = this.timing.engineLazyRefreshMaxAgeMs ?? ENGINE_LAZY_REFRESH_MAX_AGE_MS;
    void this.refreshEngines(
      staleEngines.length === 1 ? staleEngines[0].engine : undefined,
      { silent: true, maxAgeMs },
    );
  }

  private async refreshEngines(
    engine?: string,
    options?: { silent?: boolean; maxAgeMs?: number },
  ): Promise<void> {
    if (this.enginesRefreshing || !this.online) return;
    const silent = Boolean(options?.silent);
    this.enginesRefreshing = true;
    if (!silent) this.error = '';
    this.renderRailState();
    this.syncNewEngineStrip();
    if (!silent) this.render();
    try {
      const result = await this.client.refreshCockpitEngines(
        engine,
        options?.maxAgeMs ? { maxAgeMs: options.maxAgeMs } : undefined,
      );
      if (this.data && result.engines.length) {
        const byEngine = new Map((this.data.engines ?? []).map(item => [item.engine, item]));
        for (const item of result.engines) {
          const prev = byEngine.get(item.engine);
          byEngine.set(item.engine, {
            ...(prev?.usageSummary && !item.usageSummary ? { usageSummary: prev.usageSummary } : {}),
            ...(prev?.accountsPreview && !item.accountsPreview ? { accountsPreview: prev.accountsPreview } : {}),
            ...(prev?.poolSummary && !item.poolSummary ? { poolSummary: prev.poolSummary } : {}),
            ...(prev?.activeAccountId && !item.activeAccountId ? { activeAccountId: prev.activeAccountId } : {}),
            ...(prev?.activeAccountName && !item.activeAccountName ? { activeAccountName: prev.activeAccountName } : {}),
            ...(prev?.enabled !== undefined && item.enabled === undefined ? { enabled: prev.enabled } : {}),
            ...(prev?.installed !== undefined && item.installed === undefined ? { installed: prev.installed } : {}),
            ...item,
          });
        }
        this.data = { ...this.data, engines: [...byEngine.values()] };
      }
      await this.refresh();
    } catch (error) {
      if (!silent) this.error = `刷新本机引擎状态失败：${(error as Error).message}`;
    } finally {
      this.enginesRefreshing = false;
      if (silent) {
        this.renderRailState(true);
        this.syncNewEngineStrip();
        if (this.activeView === 'engines') void this.enginesCtrl?.load();
      } else {
        this.render();
        this.renderRailState(true);
        if (this.activeView === 'engines') void this.enginesCtrl?.load();
      }
    }
  }

  private renderNewEngineStripHtml(agent: CockpitAgent | undefined): string {
    const status = agent ? this.data?.engines?.find(candidate => candidate.engine === agent.engine) : undefined;
    if (!status) return '';
    const refreshing = this.enginesRefreshing || Boolean(status.refreshing);
    return `<button type="button" class="cockpit-engine-strip-btn${refreshing ? ' is-spinning' : ''}" data-cockpit-engines-refresh${!this.online || refreshing ? ' disabled' : ''}>${RAIL_ICONS.refresh}<span>${refreshing ? '正在检测…' : '重新检测本机模型与状态'}</span></button>`;
  }

  private syncNewEngineStrip(): void {
    const strip = this.root.querySelector<HTMLElement>('[data-new-engine-strip]');
    if (!strip) return;
    const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
    const html = this.renderNewEngineStripHtml(agent);
    strip.innerHTML = html;
    strip.hidden = !html;
  }

  private resolveDefaultModelSub(options: readonly SessionModelOption[], runtimeValue?: string, agentDefault?: string): string {
    const resolved = shortModelLabel(options, 'default', runtimeValue);
    if (resolved && resolved !== '默认') return resolved;
    const defaultOpt = options.find(opt => opt.value === 'default');
    if (defaultOpt?.label) {
      const m = /[（(](?:当前\s*)?([^）)]+)[）)]/.exec(defaultOpt.label);
      if (m?.[1]?.trim()) return m[1].trim();
    }
    return agentDefault?.trim() || '';
  }

  private newModelControlKey(agent: CockpitAgent | undefined, disabled: boolean): string {
    return JSON.stringify([
      agent?.id, agent?.engine, agent?.defaultModel, agent?.allowCustomModel, agent?.models,
      this.newModel, this.newEffort,
      this.modelEffortPopover === 'new',
      this.newCustomModelOpen, this.effortFallbackNotice, disabled,
    ]);
  }

  private sessionComposeControlsKey(item: CockpitItem, agent: CockpitAgent | undefined, engine: string): string {
    return JSON.stringify([
      engine, item.session.permissionMode, item.session.model, item.session.effort, item.session.serviceTier,
      agent?.allowCustomModel, agent?.models,
      this.headerCustomModel.open && this.headerCustomModel.workItemId === item.workItem.id,
      this.modelEffortPopover === 'session',
      this.permissionPopover === 'session',
      this.serviceTierPopover === 'session',
      this.effortFallbackNotice, this.online, this.busy, item.stage.status, item.session.state,
      Boolean(item.session.hibernated), Boolean(item.session.retireAfterTurn), Boolean(item.workItem.archivedAt),
      Boolean(item.session.resume?.available), Boolean(item.session.restart?.available), item.session.restart?.kind ?? '',
    ]);
  }

  /** 会话当前的执行 Agent 的名字；Agent 已不在驾驶舱里时按引擎取默认名 */
  private sessionAgentName(item: CockpitItem): string {
    const agentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const agent = this.data?.agents.find(candidate => candidate.id === agentId);
    return agentDisplayName(agent);
  }

  /** 会话所属项目的名字；只有一个项目时返回 undefined（不显示徽标、不按项目搜索） */
  private sessionProjectName(item: CockpitItem): string | undefined {
    const projects = cockpitProjects(this.data);
    if (projects.length < 2) return undefined;
    return disambiguateProjectNames(projects).get(item.workItem.projectId) ?? item.workItem.projectId;
  }

  /** 会话头部的项目徽标：只有一个项目时不显示 */
  private sessionProjectBadge(item: CockpitItem): string {
    const name = this.sessionProjectName(item);
    if (!name) return '';
    return `<span class="session-project-badge" title="项目：${esc(name)}">${FLOW_ICONS.folder}<span>${esc(name)}</span></span>`;
  }

  /** 新建会话的项目（多项目时由项目选择器决定） */
  private newProject(): CockpitProject | undefined {
    return resolveNewSessionProject(this.data, this.newProjectId);
  }

  /** 能在新建会话所选项目里开会话的 Agent */
  private newAgents(): CockpitAgent[] {
    return agentsForProject(this.data?.agents ?? [], this.newProject()?.id);
  }

  /** 一个会话可交接 / 转交的 Agent：能用这个会话所属项目的 */
  private agentsForItem(item: CockpitItem): CockpitAgent[] {
    return agentsForProject(this.data?.agents ?? [], item.workItem.projectId);
  }

  /** 新建会话的项目：只有一个项目时是静态标签，多个时是选择器 */
  private renderNewProjectControl(disabled: boolean): string {
    const projects = cockpitProjects(this.data);
    const selected = this.newProject();
    if (!selected) return '';
    const labels = disambiguateProjectNames(projects);
    const labelOf = (project: CockpitProject) => labels.get(project.id) ?? project.name;
    if (projects.length < 2) return `<span class="cockpit-project-pill" title="${esc(projectRowTooltip(selected, labelOf(selected)))}">${esc(labelOf(selected))}</span>`;
    const open = !disabled && this.projectPopoverOpen;
    const popoverBody = open
      ? `<div class="cockpit-picker-head"><span class="cockpit-picker-title">选择项目</span></div><div class="cockpit-picker-list" role="listbox" aria-label="项目">${projects.map(project => {
          const active = project.id === selected.id;
          const label = labelOf(project);
          const missing = project.pathExists === false;
          return `<button type="button" class="cockpit-picker-option${active ? ' is-selected' : ''}${missing ? ' is-missing' : ''}" role="option" aria-selected="${active}" tabindex="${active ? '0' : '-1'}" data-project-pick="${esc(project.id)}" title="${esc(projectRowTooltip(project, label))}"><span class="cockpit-project-folder" aria-hidden="true">${RAIL_ICONS.folder}</span><span class="cockpit-picker-option-main"><span class="cockpit-picker-option-label">${esc(label)}</span>${missing ? '<span class="cockpit-picker-option-sub">目录不存在</span>' : ''}</span><span class="cockpit-picker-check">${active ? RAIL_ICONS.check : ''}</span></button>`;
        }).join('')}</div><button type="button" class="cockpit-picker-option cockpit-picker-add" data-add-project title="添加本地项目（⇧⌘O）"><span class="cockpit-project-folder" aria-hidden="true"><svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true"><path d="M7 2.5v9M2.5 7h9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></span><span class="cockpit-picker-option-main"><span class="cockpit-picker-option-label">添加本地项目…</span></span></button>`
      : '';
    return `<span class="cockpit-picker-anchor cockpit-project-anchor"><button type="button" class="cockpit-project-pill cockpit-project-pick${open ? ' is-open' : ''}" data-project-pick-toggle aria-label="项目：${esc(labelOf(selected))}" aria-haspopup="dialog" aria-expanded="${open}" aria-controls="cockpit-project-new" title="切换项目"${disabled ? ' disabled' : ''}><span>${esc(labelOf(selected))}</span><svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3 4.5L6 7.5L9 4.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button><div id="cockpit-project-new" class="cockpit-picker-popover cockpit-project-popover" data-project-popover role="dialog" aria-label="选择项目"${open ? '' : ' hidden'}>${popoverBody}</div></span>`;
  }

  private syncNewProjectControl(): void {
    const wrap = this.root.querySelector<HTMLElement>('[data-new-project-wrap]');
    if (!wrap) return;
    const disabled = !this.online || this.busy || !this.data?.available;
    const projects = cockpitProjects(this.data);
    const key = JSON.stringify([projects.map(project => [project.id, project.name, project.workspaceDir, project.pathExists, project.currentBranch, project.remoteLabel]), this.newProject()?.id, this.projectPopoverOpen, disabled]);
    if (wrap.dataset.projectKey === key) return;
    wrap.dataset.projectKey = key;
    wrap.innerHTML = this.renderNewProjectControl(disabled);
    if (this.projectPopoverOpen) {
      this.positionProjectPopover();
    }
  }

  private positionProjectPopover(): void {
    this.positionViewportPopover(
      this.root.querySelector<HTMLElement>('[data-project-popover]'),
      this.root.querySelector<HTMLElement>('[data-project-pick-toggle]'),
      { fallbackWidth: 240, fallbackHeight: 160 },
    );
  }

  private closeProjectPopover(restoreFocus = false): void {
    if (!this.projectPopoverOpen) return;
    this.projectPopoverOpen = false;
    this.render();
    if (restoreFocus) this.root.querySelector<HTMLButtonElement>('[data-project-pick-toggle]')?.focus();
  }

  /** 侧栏项目行「+」与「⋯ → 在此项目新建会话」：打开新建页并选中这个项目 */
  private newSessionIn(projectId: string): void {
    this.requestSelect(undefined, {
      onAfterSelect: () => {
        this.selectNewProject(projectId);
        this.root.querySelector<HTMLElement>('[data-composer-editor="new"]')?.focus();
      },
    });
  }

  /** 换新建会话的项目：Agent 不能用这个项目时换成第一个能用的；工作区模式按项目记忆重新取 */
  private selectNewProject(projectId: string): void {
    if (!cockpitProjects(this.data).some(project => project.id === projectId)) return;
    this.newProjectId = projectId;
    savePreference('newSessionProject', projectId);
    this.projectPopoverOpen = false;
    const agents = this.newAgents();
    if (agents.length && !agents.some(agent => agent.id === this.newAgent)) this.selectNewAgent(agents[0].id);
    this.slashCtrl.close();
    this.render();
  }

  private renderNewAgentControl(selectedAgent: CockpitAgent | undefined, disabled: boolean): string {
    const agents = this.newAgents();
    const open = !disabled && this.agentPopoverOpen && agents.length > 0;
    const selectedId = selectedAgent?.id ?? this.newAgent;
    const selectedEngine = selectedAgent?.engine ?? 'claude-code';
    const selectedLabel = agentDisplayName(selectedAgent, selectedEngine);
    const q = this.agentSearchQuery.trim().toLowerCase();
    const filtered = q
      ? agents.filter(a => `${a.name} ${a.displayName ?? ''} ${a.shortName ?? ''} ${a.engine} ${a.id}`.toLowerCase().includes(q))
      : agents;
    const searchHtml = agents.length > 4
      ? `<div class="cockpit-picker-search"><input type="search" data-agent-search value="${esc(this.agentSearchQuery)}" placeholder="搜索已启用 Agent…" aria-label="搜索 Agent"></div>`
      : '';
    const popoverBody = open
      ? `<div class="cockpit-picker-head cockpit-agent-head"><span class="cockpit-picker-title">选择 Agent</span><span class="cockpit-picker-count">${agents.length}</span></div>${searchHtml}<div class="cockpit-picker-list cockpit-agent-list" role="listbox" aria-label="执行 Agent">${filtered.length ? filtered.map(agent => {
          const active = agent.id === selectedId;
          const isNative = agent.engine === 'claude-code' || agent.engine === 'codex' || agent.engine === 'agy';
          const protoTag = !isNative ? `<span class="cockpit-agent-proto-tag">${esc(protocolDisplayLabel(agent.protocol, agent.engine))}</span>` : '';
          return `<button type="button" class="cockpit-picker-option cockpit-agent-option${active ? ' is-selected' : ''}" role="option" aria-selected="${active}" tabindex="${active ? '0' : '-1'}" data-agent-pick="${esc(agent.id)}" data-agent-engine="${esc(agent.engine)}"><span class="cockpit-agent-option-icon ${agentEngineClass(agent.engine)}" aria-hidden="true">${agentEngineIcon(agent.iconKey || agent.engine)}</span><span class="cockpit-picker-option-main"><span class="cockpit-picker-option-label">${esc(agentDisplayName(agent))}</span>${protoTag}</span><span class="cockpit-picker-check">${active ? RAIL_ICONS.check : ''}</span></button>`;
        }).join('') : '<div class="cockpit-picker-empty">没有匹配的 Agent</div>'}</div><div class="cockpit-picker-foot"><button type="button" class="cockpit-picker-option cockpit-picker-add" data-open-engines-view="all"><span class="cockpit-picker-option-main"><span class="cockpit-picker-option-label">管理 / 发现更多 Agent…</span></span></button></div>`
      : '';
    return `<span class="cockpit-picker-anchor cockpit-agent-anchor"><input type="hidden" name="agent" value="${esc(selectedId)}"><button type="button" class="cockpit-ghost-btn cockpit-icon-btn cockpit-agent-trigger${open ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}" data-agent-toggle data-agent-value="${esc(selectedId)}" data-agent-engine="${esc(selectedEngine)}" aria-label="执行 Agent：${esc(selectedLabel)}" aria-haspopup="dialog" aria-expanded="${open}" aria-controls="cockpit-agent-new" title="执行 Agent：${esc(selectedLabel)}"${disabled ? ' disabled' : ''}><span class="cockpit-agent-trigger-icon ${agentEngineClass(selectedEngine)}" aria-hidden="true">${agentEngineIcon(selectedAgent?.iconKey || selectedEngine)}</span></button><div id="cockpit-agent-new" class="cockpit-picker-popover cockpit-agent-popover" data-agent-popover role="dialog" aria-label="选择 Agent"${open ? '' : ' hidden'}>${popoverBody}</div></span>`;
  }

  private syncNewAgentControl(): void {
    const wrap = this.root.querySelector<HTMLElement>('[data-new-agent-wrap]');
    if (!wrap) return;
    const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
    const disabled = !this.online || this.busy || !this.data?.available || !this.newAgents().length;
    const key = JSON.stringify([this.newAgents().map(a => [a.id, a.name, a.engine, a.iconKey, a.protocol]), this.newAgent, this.agentPopoverOpen, this.agentSearchQuery, disabled]);
    if (wrap.dataset.agentKey === key) return;
    const prevSearch = wrap.querySelector<HTMLInputElement>('[data-agent-search]');
    const searchFocused = Boolean(prevSearch && document.activeElement === prevSearch);
    const selStart = prevSearch?.selectionStart ?? null;
    const selEnd = prevSearch?.selectionEnd ?? null;
    wrap.dataset.agentKey = key;
    wrap.innerHTML = this.renderNewAgentControl(agent, disabled);
    if (this.agentPopoverOpen) this.positionAgentPopover();
    if (searchFocused) {
      const nextSearch = wrap.querySelector<HTMLInputElement>('[data-agent-search]');
      if (nextSearch) {
        nextSearch.focus();
        if (selStart !== null && selEnd !== null) {
          try { nextSearch.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
        }
      }
    }
  }

  private hasOpenPositionedPopover(): boolean {
    return Boolean(
      this.modelEffortPopover
      || this.composerAddPopover
      || this.permissionPopover
      || this.serviceTierPopover
      || this.agentPopoverOpen
      || this.projectPopoverOpen
      || this.collabPopoverScope
      || this.slashCtrl.isOpen
      || this.handoffPalette
      || this.sessionOverviewOpen
      || this.sessionMoreMenuOpen,
    );
  }

  private repositionOpenPopovers(opts: { scrollSelected?: boolean } = {}): void {
    if (this.lifetime.signal.aborted) return;
    if (this.modelEffortPopover) this.positionModelEffortPopover(this.modelEffortPopover, { scrollSelected: opts.scrollSelected ?? false });
    if (this.composerAddPopover) this.positionComposerAddPopover(this.composerAddPopover);
    if (this.permissionPopover) this.positionPermissionPopover(this.permissionPopover);
    if (this.serviceTierPopover) this.positionServiceTierPopover(this.serviceTierPopover);
    if (this.agentPopoverOpen) this.positionAgentPopover();
    if (this.projectPopoverOpen) this.positionProjectPopover();
    if (this.collabPopoverScope) this.positionCollabPopover(this.collabPopoverScope);
    if (this.slashCtrl.isOpen) this.slashCtrl.positionPopover();
    if (this.handoffPalette) this.fitHandoffPalette();
    if (this.sessionOverviewOpen || this.sessionMoreMenuOpen) this.fitSessionHeaderPopovers();
  }

  /** 约束会话顶栏绝对定位浮层（概览与「⋯」菜单）在当前 chat pane 可见区域内，避免矮窗口或顶栏更新条下被 overflow:hidden 裁切 */
  private fitSessionHeaderPopovers(): void {
    const pane = this.root.querySelector<HTMLElement>('.session-chat-pane');
    if (!pane) return;
    const paneRect = pane.getBoundingClientRect();
    const vh = typeof window !== 'undefined' ? (window.innerHeight || document.documentElement.clientHeight || 0) : 0;
    const vw = typeof window !== 'undefined' ? (window.innerWidth || document.documentElement.clientWidth || 0) : 0;
    const maxBottom = paneRect.height > 0
      ? (vh > 0 ? Math.min(paneRect.bottom, vh) : paneRect.bottom) - 12
      : (vh > 0 ? vh - 12 : 0);
    const minLeft = paneRect.width > 0 ? Math.max(12, paneRect.left + 8) : 12;
    const maxRight = paneRect.width > 0
      ? (vw > 0 ? Math.min(vw - 12, paneRect.right - 8) : paneRect.right - 8)
      : (vw > 0 ? vw - 12 : 0);

    for (const sel of ['[data-session-overview-popover]', '[data-session-more-menu]']) {
      const pop = this.root.querySelector<HTMLElement>(sel);
      if (!pop || pop.hidden) continue;
      pop.style.removeProperty('max-height');
      pop.style.removeProperty('max-width');
      pop.style.removeProperty('right');
      const availW = maxRight > minLeft ? Math.floor(maxRight - minLeft) : 0;
      if (availW > 0 && paneRect.width > 0) {
        pop.style.maxWidth = `${availW}px`;
      }
      const rect = pop.getBoundingClientRect();
      if (maxBottom > 0 && rect.top > 0) {
        const availH = Math.max(120, Math.floor(maxBottom - rect.top));
        pop.style.maxHeight = `${availH}px`;
      }
      if (rect.width > 0 && rect.left < minLeft && maxRight > minLeft) {
        const shiftRight = Math.min(minLeft - rect.left, Math.max(0, maxRight - rect.right));
        if (shiftRight > 0) pop.style.right = `${-Math.round(shiftRight)}px`;
      }
    }
  }

  private schedulePopoverReposition(): void {
    if (!this.hasOpenPositionedPopover()) return;
    const flush = () => {
      this.popoverRepositionRaf = undefined;
      this.repositionOpenPopovers({ scrollSelected: false });
    };
    if (typeof requestAnimationFrame === 'function') {
      if (this.popoverRepositionRaf === undefined) this.popoverRepositionRaf = requestAnimationFrame(flush);
    } else {
      flush();
    }
  }

  private ensurePopoverResizeObserver(): void {
    if (this.popoverResizeObserver || typeof ResizeObserver !== 'function') return;
    this.popoverResizeObserver = new ResizeObserver(() => {
      if (this.hasOpenPositionedPopover()) this.schedulePopoverReposition();
    });
    const content = this.getShellRefs()?.content ?? this.root.querySelector<HTMLElement>('[data-cockpit-content]');
    if (content) this.popoverResizeObserver.observe(content);
  }

  private observeComposerForPopovers(composer: HTMLElement | null): void {
    if (!composer) return;
    this.ensurePopoverResizeObserver();
    if (!this.popoverResizeObserver || this.observedPopoverComposer === composer) return;
    if (this.observedPopoverComposer) {
      try { this.popoverResizeObserver.unobserve(this.observedPopoverComposer); } catch { /* ignore */ }
    }
    this.observedPopoverComposer = composer;
    this.popoverResizeObserver.observe(composer);
  }

  private positionViewportPopover(
    popover: HTMLElement | null,
    trigger: HTMLElement | null,
    opts: { preferRight?: boolean; fallbackWidth?: number; fallbackHeight?: number } = {},
  ): void {
    if (!popover || popover.hidden || !trigger) return;
    const composer = trigger.closest<HTMLElement>('.cockpit-composer');
    if (composer) this.observeComposerForPopovers(composer);
    const bounds = trigger.getBoundingClientRect();
    const width = popover.offsetWidth || opts.fallbackWidth || 0;
    const height = popover.offsetHeight || opts.fallbackHeight || 0;
    const vw = typeof window !== 'undefined' ? (window.innerWidth || document.documentElement.clientWidth || 0) : 0;
    const vh = typeof window !== 'undefined' ? (window.innerHeight || document.documentElement.clientHeight || 0) : 0;
    const alignRight = Boolean(opts.preferRight) && typeof bounds.right === 'number';
    const preferredLeft = alignRight ? bounds.right - width : bounds.left;
    const left = vw > 0 ? Math.max(12, Math.min(preferredLeft, vw - 12 - width)) : Math.max(12, preferredLeft);
    const aboveTop = bounds.top - height - 8;
    const hasBottom = typeof bounds.bottom === 'number' && bounds.bottom > bounds.top;
    let top: number;
    let placedBelow = false;
    if (aboveTop >= 12 || !hasBottom) {
      top = vh > 0 ? Math.max(12, Math.min(aboveTop, vh - 12 - height)) : Math.max(12, aboveTop);
    } else {
      const belowTop = bounds.bottom + 8;
      const availAbove = Math.max(0, bounds.top - 20);
      const availBelow = vh > 0 ? Math.max(0, vh - 12 - belowTop) : height;
      if (availBelow >= height || availBelow > availAbove) {
        placedBelow = true;
        top = vh > 0 ? Math.max(12, Math.min(belowTop, vh - 12 - height)) : belowTop;
      } else {
        top = vh > 0 ? Math.max(12, Math.min(aboveTop, vh - 12 - height)) : Math.max(12, aboveTop);
      }
    }
    popover.style.transformOrigin = `${placedBelow ? 'top' : 'bottom'} ${alignRight ? 'right' : 'left'}`;
    // 固定到视口，避免新建表单的滚动容器裁掉浮层；尺寸不受入场动画缩放影响，同时防包含块原点偏移。
    applyFixedViewportCoords(popover, { left, top }, { width: vw, height: vh });
  }

  private handleListboxPopoverKeydown(
    event: KeyboardEvent,
    target: Element,
    opts: { toggleSelector: string; popoverSelector: string; itemSelector: string; close: () => void },
  ): void {
    if (target.matches(opts.toggleSelector) && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault(); event.stopPropagation();
      (target as HTMLButtonElement).click();
    } else if (target.closest(opts.popoverSelector)) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); opts.close(); }
      else if (event.key === 'Tab') { opts.close(); }
      else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.stopPropagation(); }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); event.stopPropagation();
        const items = [...this.root.querySelectorAll<HTMLButtonElement>(opts.itemSelector)];
        if (!items.length) return;
        const index = items.indexOf(target as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        for (const item of items) item.tabIndex = -1;
        items[next].tabIndex = 0;
        items[next].focus({ preventScroll: true });
      }
    }
  }

  private positionAgentPopover(): void {
    this.positionViewportPopover(
      this.root.querySelector<HTMLElement>('[data-agent-popover]'),
      this.root.querySelector<HTMLElement>('[data-agent-toggle]'),
      { fallbackWidth: 224, fallbackHeight: 160 },
    );
  }

  private closeAgentPopover(restoreFocus = false): void {
    if (!this.agentPopoverOpen) return;
    this.agentPopoverOpen = false;
    this.render();
    if (restoreFocus) this.root.querySelector<HTMLButtonElement>('[data-agent-toggle]')?.focus();
  }

  private selectNewAgent(agentId: string): void {
    const agent = this.data?.agents.find(candidate => candidate.id === agentId);
    if (!agent) return;
    this.newAgent = agent.id;
    this.newPermissionMode = coercePermissionMode(agent.permissionMode ?? defaultPermissionModeForEngine(agent.engine));
    this.newModel = 'default';
    this.newEffort = 'default';
    this.newServiceTier = 'default';
    this.effortFallbackNotice = '';
    this.newCustomModelOpen = false;
    this.newCustomModelDraft = '';
    this.modelEffortPopover = null;
    this.permissionPopover = null;
    this.serviceTierPopover = null;
    this.agentPopoverOpen = false;
    this.composerAddPopover = null;
    this.slashCtrl.close();
    this.syncNewAgentControl();
    this.syncNewPermissionControl();
    this.syncNewGoalControl();
    this.syncNewCollabControl();
    this.syncNewModelControl(true);
    this.syncNewServiceTierControl(true);
    this.syncNewEngineStrip();
    this.slashCtrl.prefetch('new');
    this.slashCtrl.syncComposerTokens('new', { forceAll: true });
  }

  private renderPermissionControlHtml(scope: 'new' | 'session', engine: string, selected: ReturnType<typeof coercePermissionMode>, disabled: boolean): string {
    const open = !disabled && this.permissionPopover === scope;
    const nextTurn = scope === 'session' && engine === 'codex';
    const matchedAgent = this.data?.agents.find(candidate => candidate.engine === engine);
    const rawModes = matchedAgent?.capabilities?.permissionModes;
    const allowedModes = rawModes?.length
      ? permissionModesForEngine(engine).filter(mode => rawModes.includes(mode))
      : permissionModesForEngine(engine);
    const effectiveModes = allowedModes.length ? allowedModes : permissionModesForEngine(engine);
    const effectiveSelected = effectiveModes.includes(selected) ? selected : effectiveModes[0];
    const isBypass = effectiveSelected === 'bypassPermissions';
    const l3Note = matchedAgent?.capabilities?.hostApproval === 'none'
      ? '<p class="cockpit-permission-note">该引擎由 CLI 自行执行工具，暂不支持逐项弹窗拦截，驾驶舱通过独立 Worktree 与快照兜底（L3）</p>'
      : '';
    return `<span class="cockpit-picker-anchor cockpit-permission-anchor">${scope === 'new' ? `<input type="hidden" name="permissionMode" value="${effectiveSelected}">` : ''}<button type="button" class="cockpit-ghost-btn cockpit-icon-btn cockpit-permission-trigger${isBypass ? ' is-bypass' : ''}${open ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}" data-permission-toggle="${scope}"${scope === 'session' ? ' data-session-mode' : ''} data-permission-value="${effectiveSelected}" aria-label="权限模式：${permissionModeLabel[effectiveSelected]}" aria-haspopup="dialog" aria-expanded="${open}" aria-controls="cockpit-permission-${scope}" title="权限模式：${permissionModeLabel[effectiveSelected]}${nextTurn ? '（Codex 下一轮生效）' : ''}"${disabled ? ' disabled' : ''}><span class="cockpit-permission-trigger-icon" aria-hidden="true">${PERMISSION_DETAILS[effectiveSelected].icon}</span></button><div id="cockpit-permission-${scope}" class="cockpit-picker-popover cockpit-permission-popover" data-permission-popover="${scope}" role="dialog" aria-label="操作审批"${open ? '' : ' hidden'}><div class="cockpit-picker-head cockpit-permission-head"><span class="cockpit-picker-title">应如何批准操作？</span><span class="cockpit-picker-meta">${esc(engineLabel(engine))}</span></div><div class="cockpit-permission-list" role="listbox" aria-label="权限模式">${effectiveModes.map(mode => {
      const active = mode === effectiveSelected;
      const { description, icon } = PERMISSION_DETAILS[mode];
      return `<button type="button" class="cockpit-picker-option cockpit-permission-option${active ? ' is-selected' : ''}" role="option" aria-selected="${active}" tabindex="${active ? '0' : '-1'}" data-permission-pick="${mode}" data-permission-scope="${scope}"><span class="cockpit-permission-icon">${icon}</span><span class="cockpit-picker-option-main"><span class="cockpit-picker-option-label">${permissionModeLabel[mode]}</span><span class="cockpit-picker-option-sub">${description}</span></span><span class="cockpit-picker-check">${active ? RAIL_ICONS.check : ''}</span></button>`;
    }).join('')}</div>${nextTurn ? '<p class="cockpit-permission-note">权限更改于下一轮生效</p>' : l3Note}</div></span>`;
  }

  private syncNewPermissionControl(): void {
    const wrap = this.root.querySelector<HTMLElement>('[data-new-permission-wrap]');
    if (!wrap) return;
    const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
    const disabled = !this.online || this.busy || !this.data?.available || !this.data.agents.length;
    const key = JSON.stringify([agent?.engine, this.newPermissionMode, this.permissionPopover === 'new', disabled]);
    if (wrap.dataset.permissionKey === key) return;
    wrap.dataset.permissionKey = key;
    wrap.innerHTML = this.renderPermissionControlHtml('new', agent?.engine ?? 'claude-code', coercePermissionMode(this.newPermissionMode), disabled);
    if (this.permissionPopover === 'new') this.positionPermissionPopover('new');
  }

  private positionPermissionPopover(scope: 'new' | 'session'): void {
    const trigger = this.root.querySelector<HTMLElement>(`[data-permission-toggle="${scope}"]`);
    this.positionViewportPopover(
      this.root.querySelector<HTMLElement>(`[data-permission-popover="${scope}"]`),
      trigger,
      { preferRight: Boolean(trigger?.closest('.cockpit-composer-submit')) },
    );
  }

  private closePermissionPopover(restoreFocus = false): void {
    const scope = this.permissionPopover;
    if (!scope) return;
    this.permissionPopover = null;
    this.render();
    if (restoreFocus) this.root.querySelector<HTMLButtonElement>(`[data-permission-toggle="${scope}"]`)?.focus();
  }

  private renderServiceTierControlHtml(params: {
    scope: 'new' | 'session';
    engine: string;
    meta: ResolvedServiceTierMeta;
    disabled: boolean;
    appliesNextTurn?: boolean;
    pending?: boolean;
    error?: string;
    disabledReason?: string;
  }): string {
    const { scope, engine, meta, disabled, appliesNextTurn, pending, error, disabledReason } = params;
    if (engine === 'agy' || !meta.supported.length) return '';
    const singleTier = meta.supported.length === 1 ? meta.supported[0] : undefined;
    const mode: 'toggle' | 'menu' = singleTier ? 'toggle' : 'menu';
    const activeTier = meta.active !== 'default' ? meta.supported.find(t => t.id === meta.active) : undefined;
    const isActive = Boolean(activeTier);
    const isUltrafast = activeTier?.id === 'ultrafast';
    const isCooldown = meta.state === 'cooldown' && isActive;
    const open = !disabled && mode === 'menu' && this.serviceTierPopover === scope;
    const reasonText = disabledReason || formatServiceTierDisabledReason(meta.disabledReason);

    let tipTitle = '';
    let tipSub = '';
    let tipMeta = '';
    let tipMetaWarn = false;
    if (singleTier) {
      const copy = formatServiceTierCopy(singleTier);
      tipTitle = copy.headline;
      tipSub = copy.subline;
      if (isCooldown) {
        tipMeta = '冷却中 · 暂以标准速度运行';
        tipMetaWarn = true;
      } else if (reasonText) {
        tipMeta = reasonText;
      } else if (pending) {
        tipMeta = appliesNextTurn ? '下一轮生效' : '同步中…';
      } else if (isActive) {
        tipMeta = appliesNextTurn ? '已开启 · 下一轮生效' : '已开启 · 点击关闭';
      }
    } else if (activeTier) {
      const copy = formatServiceTierCopy(activeTier);
      tipTitle = copy.headline.toLowerCase().includes(copy.label.toLowerCase()) ? copy.headline : `${copy.label} · ${copy.headline}`;
      tipSub = copy.subline;
      if (isCooldown) {
        tipMeta = '冷却中 · 暂以标准速度运行';
        tipMetaWarn = true;
      } else if (reasonText) {
        tipMeta = reasonText;
      } else if (pending) {
        tipMeta = appliesNextTurn ? '下一轮生效' : '同步中…';
      } else {
        tipMeta = appliesNextTurn ? '下一轮生效 · 点击切换档位' : '点击切换档位';
      }
    } else {
      tipTitle = '加速档位';
      tipSub = `支持 ${meta.supported.map(t => t.name || t.id).join(' / ')}`;
      if (reasonText) tipMeta = reasonText;
    }

    const activeLabel = activeTier ? formatServiceTierCopy(activeTier).label : '标准';
    const ariaLabel = singleTier
      ? `${formatServiceTierCopy(singleTier).label} 加速：${isActive ? '已开启' : '未开启'}`
      : `速度档位：${activeLabel}`;
    const hiddenInput = scope === 'new' ? `<input type="hidden" name="serviceTier" value="${esc(meta.requested)}">` : '';
    const toggleAttrs = mode === 'toggle'
      ? ` data-service-tier-target="${esc(isActive ? 'default' : singleTier!.id)}" aria-pressed="${isActive ? 'true' : 'false'}"`
      : ` aria-haspopup="dialog" aria-expanded="${open ? 'true' : 'false'}" aria-controls="cockpit-service-tier-${scope}"`;
    const btnClasses = [
      'cockpit-ghost-btn',
      'cockpit-speed-trigger',
      isUltrafast ? 'is-ultrafast' : 'cockpit-icon-btn',
      isActive ? 'is-active' : '',
      isCooldown ? 'is-cooldown' : '',
      pending ? 'is-syncing' : '',
      open ? 'is-open' : '',
      disabled ? 'is-disabled' : '',
    ].filter(Boolean).join(' ');
    const iconHtml = isActive ? RAIL_ICONS.boltFilled : RAIL_ICONS.bolt;
    const badgeHtml = isUltrafast ? '<span class="cockpit-speed-badge">Ultra</span>' : '';
    const tipHtml = `<div class="cockpit-speed-tip" role="tooltip"><div class="cockpit-speed-tip-title">${esc(tipTitle)}</div><div class="cockpit-speed-tip-sub">${esc(tipSub)}</div>${error ? `<div class="cockpit-speed-tip-error">${esc(error)}</div>` : tipMeta ? `<div class="cockpit-speed-tip-meta${tipMetaWarn ? ' is-warn' : ''}">${esc(tipMeta)}</div>` : ''}</div>`;

    let popoverHtml = '';
    if (mode === 'menu') {
      const optionsHtml = [
        `<button type="button" class="cockpit-picker-option cockpit-speed-option${meta.isDefault ? ' is-selected' : ''}" role="option" aria-selected="${meta.isDefault ? 'true' : 'false'}" tabindex="${meta.isDefault ? '0' : '-1'}" data-service-tier-pick="default" data-service-tier-scope="${scope}"><span class="cockpit-speed-opt-icon" aria-hidden="true">${RAIL_ICONS.bolt}</span><span class="cockpit-picker-option-main"><span class="cockpit-picker-option-label">标准</span><span class="cockpit-picker-option-sub">默认速度与标准用量</span></span><span class="cockpit-picker-check">${meta.isDefault ? RAIL_ICONS.check : ''}</span></button>`,
        ...meta.supported.map(tier => {
          const selected = meta.active === tier.id;
          const copy = formatServiceTierCopy(tier);
          const ultra = tier.id === 'ultrafast';
          const sub = copy.headline.toLowerCase() === copy.label.toLowerCase()
            ? copy.subline
            : `${copy.headline} · ${copy.subline}`;
          return `<button type="button" class="cockpit-picker-option cockpit-speed-option${ultra ? ' is-ultrafast' : ''}${selected ? ' is-selected' : ''}" role="option" aria-selected="${selected ? 'true' : 'false'}" tabindex="${selected ? '0' : '-1'}" data-service-tier-pick="${esc(tier.id)}" data-service-tier-scope="${scope}"><span class="cockpit-speed-opt-icon${ultra ? ' is-ultrafast' : ' is-fast'}" aria-hidden="true">${RAIL_ICONS.boltFilled}</span><span class="cockpit-picker-option-main"><span class="cockpit-picker-option-label">${esc(copy.label)}</span><span class="cockpit-picker-option-sub">${esc(sub)}</span></span><span class="cockpit-picker-check">${selected ? RAIL_ICONS.check : ''}</span></button>`;
        }),
      ].join('');
      const noteHtml = error
        ? `<p class="cockpit-speed-note is-error">${esc(error)}</p>`
        : appliesNextTurn
          ? '<p class="cockpit-speed-note">档位更改于下一轮生效</p>'
          : '';
      popoverHtml = `<div id="cockpit-service-tier-${scope}" class="cockpit-picker-popover cockpit-speed-popover" data-service-tier-popover="${scope}" role="dialog" aria-label="速度档位"${open ? '' : ' hidden'}><div class="cockpit-picker-head cockpit-speed-head"><span class="cockpit-picker-title">速度档位</span><span class="cockpit-picker-meta">${esc(engineLabel(engine))}</span></div><div class="cockpit-speed-list" role="listbox" aria-label="速度档位">${optionsHtml}</div>${noteHtml}</div>`;
    }

    return `<span class="cockpit-picker-anchor cockpit-speed-anchor${open ? ' is-open' : ''}">${hiddenInput}<button type="button" class="${btnClasses}" data-service-tier-toggle="${scope}" data-service-tier-mode="${mode}" data-service-tier-value="${esc(meta.active)}" aria-label="${esc(ariaLabel)}"${toggleAttrs}${disabled ? ' disabled' : ''}><span class="cockpit-speed-trigger-icon" aria-hidden="true">${iconHtml}</span>${badgeHtml}</button>${tipHtml}${popoverHtml}</span>`;
  }

  private positionServiceTierPopover(scope: 'new' | 'session'): void {
    const trigger = this.root.querySelector<HTMLElement>(`[data-service-tier-toggle="${scope}"]`);
    this.positionViewportPopover(
      this.root.querySelector<HTMLElement>(`[data-service-tier-popover="${scope}"]`),
      trigger,
      { preferRight: Boolean(trigger?.closest('.cockpit-composer-submit')), fallbackWidth: 256, fallbackHeight: 196 },
    );
  }

  private closeServiceTierPopover(restoreFocus = false): void {
    const scope = this.serviceTierPopover;
    if (!scope) return;
    this.serviceTierPopover = null;
    this.render();
    if (restoreFocus) this.root.querySelector<HTMLButtonElement>(`[data-service-tier-toggle="${scope}"]`)?.focus();
  }

  private syncNewServiceTierControl(force = false): void {
    const wrap = this.root.querySelector<HTMLElement>('[data-new-service-tier-wrap]');
    if (!wrap) return;
    const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
    const engine = agent?.engine ?? 'claude-code';
    const serviceTierSupported = agent?.capabilities ? Boolean(agent.capabilities.serviceTier) : engine !== 'agy';
    const disabled = !this.online || this.busy || !this.data?.available || !this.data.agents.length;
    const options = effectiveAgentModels(agent, this.newModel);
    const meta = resolveModelServiceTierMeta(options, this.newModel, this.newServiceTier, undefined, { engine });
    const key = JSON.stringify([agent?.id, engine, serviceTierSupported, this.newModel, this.newServiceTier, meta.supported, meta.defaultServiceTier, this.serviceTierPopover === 'new', disabled]);
    if (!force && wrap.dataset.serviceTierKey === key) return;
    wrap.dataset.serviceTierKey = key;
    wrap.innerHTML = serviceTierSupported
      ? this.renderServiceTierControlHtml({
          scope: 'new',
          engine,
          meta,
          disabled,
          appliesNextTurn: engine === 'codex',
        })
      : '';
    if (serviceTierSupported && this.serviceTierPopover === 'new') this.positionServiceTierPopover('new');
  }

  private renderSessionServiceTierControl(item: CockpitItem, agent: CockpitAgent | undefined, sessionEngine: string): string {
    const serviceTierSupported = agent?.capabilities ? Boolean(agent.capabilities.serviceTier) : sessionEngine !== 'agy';
    if (!serviceTierSupported || sessionEngine === 'agy') return '';
    const model = item.session.model;
    const options = sessionModelOptions(model, agent);
    const selectedModel = model?.requested?.trim() || 'default';
    const tierState = item.session.serviceTier;
    const meta = resolveModelServiceTierMeta(options, selectedModel, tierState?.requested, tierState, {
      modelPending: Boolean(model?.pending),
      engine: sessionEngine,
    });
    if (!meta.supported.length) return '';
    const canEditBase = this.canEditSessionControls(item);
    const canEdit = canEditBase && tierState?.switchable !== false;
    const disabledReason = !canEdit
      ? (formatServiceTierDisabledReason(tierState?.disabledReason)
        || (item.session.state === 'accepted'
          ? '会话已验收结束，不可更改'
          : item.workItem.archivedAt
            ? '会话已归档，请先取消归档'
            : item.session.state === 'elsewhere'
              ? '会话在别处继续，请先接回'
              : '当前状态暂不可切换速度档位'))
      : undefined;
    return this.renderServiceTierControlHtml({
      scope: 'session',
      engine: sessionEngine,
      meta,
      disabled: !canEdit,
      appliesNextTurn: Boolean(tierState?.appliesNextTurn || sessionEngine === 'codex'),
      pending: tierState?.pending,
      error: tierState?.error,
      disabledReason,
    });
  }

  private positionModelEffortPopover(scope: 'new' | 'session', opts: { scrollSelected?: boolean } = {}): void {
    const popover = this.root.querySelector<HTMLElement>(`[data-me-popover="${scope}"]`);
    if (!popover || popover.hidden) return;
    const composer = popover.closest<HTMLElement>('.cockpit-composer');
    if (composer) this.observeComposerForPopovers(composer);
    const preferRight = Boolean(popover.closest('.cockpit-composer-submit'));
    popover.classList.toggle('is-align-right', preferRight);
    popover.classList.remove('is-align-left');
    popover.style.removeProperty('right');
    popover.style.removeProperty('left');
    popover.style.removeProperty('max-width');
    if (typeof window !== 'undefined') {
      const vw = window.innerWidth || document.documentElement.clientWidth || 0;
      const clipPane = popover.closest<HTMLElement>('.session-chat-pane, .cockpit-new');
      const clipRect = clipPane?.getBoundingClientRect();
      const hasClip = Boolean(clipRect && clipRect.width > 0 && clipRect.right > clipRect.left);
      const minLeft = hasClip ? Math.max(12, clipRect!.left + 8) : 12;
      const maxRight = hasClip
        ? (vw > 0 ? Math.min(vw - 12, clipRect!.right - 8) : clipRect!.right - 8)
        : (vw > 0 ? vw - 12 : 0);
      const maxAvailWidth = maxRight > minLeft ? Math.floor(maxRight - minLeft) : 0;
      if (hasClip && maxAvailWidth > 0 && maxAvailWidth < 344) {
        popover.style.maxWidth = `${maxAvailWidth}px`;
      }
      const rect = popover.getBoundingClientRect();
      if (rect.width > 0 && maxRight > minLeft) {
        if (preferRight && rect.left < minLeft) {
          const shiftRight = Math.min(minLeft - rect.left, Math.max(0, maxRight - rect.right));
          if (shiftRight > 0) popover.style.right = `${-Math.round(shiftRight)}px`;
        } else if (!preferRight && rect.right > maxRight) {
          popover.classList.add('is-align-right');
          const after = popover.getBoundingClientRect();
          if (after.width > 0 && after.left < minLeft) {
            const shiftRight = Math.min(minLeft - after.left, Math.max(0, maxRight - after.right));
            if (shiftRight > 0) popover.style.right = `${-Math.round(shiftRight)}px`;
          }
        }
      }
    }
    if (opts.scrollSelected !== false) {
      popover.querySelector<HTMLElement>('[data-model-list] .cockpit-picker-option.is-selected')?.scrollIntoView?.({ block: 'nearest' });
    }
  }

  private renderEffortTicksHtml(levels: readonly string[], activeIdx: number, syncing = false): string {
    if (levels.length <= 1) return '';
    return `<span class="cockpit-me-ticks${syncing ? ' is-syncing' : ''}" data-effort-ticks aria-hidden="true">${levels.map((_, i) => `<span class="cockpit-me-tick${i <= activeIdx ? ' is-on' : ''}" data-effort-tick-idx="${i}"></span>`).join('')}</span>`;
  }

  private renderModelRowCapabilityHtml(opt: SessionModelOption | undefined, engine: string): string {
    const count = opt?.supportedEfforts?.length ?? 0;
    if (count > 1) {
      const dots = Array.from({ length: Math.min(count, 5) }, () => '<i></i>').join('');
      return `<span class="cockpit-me-row-dots" aria-hidden="true" title="支持 ${count} 档推理强度">${dots}</span>`;
    }
    if (opt && opt.value !== 'default' && (count === 1 || engine === 'agy')) {
      return '<span class="cockpit-me-row-fixed">固定</span>';
    }
    return '';
  }

  private renderCaliperSectionHtml(params: {
    scope: 'new' | 'session' | 'handoff';
    effortMeta: ResolvedEffortMeta;
    canEditEffort: boolean;
    appliesNextTurn?: boolean;
    modelPending?: boolean;
    effortPending?: boolean;
    modelError?: string;
    effortError?: string;
    fallbackNotice?: string;
    fixedLabel?: string;
  }): string {
    const {
      scope, effortMeta, canEditEffort, appliesNextTurn,
      modelPending, effortPending, modelError, effortError, fallbackNotice, fixedLabel,
    } = params;
    const levels = effortMeta.supported;
    const hasAdjustableEffort = levels.length > 1;
    const effortActive = effortMeta.active || 'default';
    const effortDisplay = levels.length ? effortActive : (effortMeta.isDefault ? '默认' : effortActive);
    const errors = [modelError, effortError].filter((v): v is string => Boolean(v));
    const errorsHtml = errors.map(text => `<div class="cockpit-effort-error" role="status">${esc(text)}</div>`).join('');

    if (!hasAdjustableEffort) {
      const whisper = fallbackNotice || (appliesNextTurn && modelPending ? '下一轮生效' : '');
      return `<div class="cockpit-me-fixed"><span class="cockpit-caliper-label">推理强度</span><span class="cockpit-me-fixed-val" data-effort-current>${esc(fixedLabel ?? '固定推理')}</span></div>${whisper ? `<div class="cockpit-me-whisper" data-effort-whisper><span class="cockpit-me-whisper-dot" aria-hidden="true"></span><span>${esc(whisper)}</span></div>` : ''}${errorsHtml}`;
    }

    const idx = Math.max(0, levels.indexOf(effortActive));
    const progress = idx / (levels.length - 1);
    const notes: string[] = [];
    if (fallbackNotice) notes.push(fallbackNotice);
    else if (effortPending || modelPending) notes.push(appliesNextTurn ? '下一轮生效' : '同步中…');
    else if (appliesNextTurn) notes.push('Codex 变更将在下一轮生效');

    return `<div class="cockpit-caliper-head"><span class="cockpit-caliper-label">推理强度</span><span class="cockpit-me-effort-val" data-effort-current>${esc(effortDisplay)}</span></div><div class="cockpit-effort-track${!canEditEffort ? ' is-disabled' : ''}" data-effort-track="${scope}" data-effort-levels="${esc(levels.join(','))}" data-effort-disabled="${!canEditEffort ? 'true' : 'false'}" style="--effort-p:${progress.toFixed(4)}" tabindex="0" role="slider" aria-label="推理强度" aria-valuemin="0" aria-valuemax="${levels.length - 1}" aria-valuenow="${idx}" aria-valuetext="${esc(effortActive)}"><div class="cockpit-caliper-rail" aria-hidden="true"></div><div class="cockpit-effort-fill" aria-hidden="true"></div><div class="cockpit-effort-stops" aria-hidden="true">${levels.map((lv, i) => {
      const stopP = i / (levels.length - 1);
      return `<span class="cockpit-effort-dot${i < idx ? ' is-filled' : ''}${i === idx ? ' is-current' : ''}" data-effort-dot-idx="${i}" data-effort-stop="${esc(lv)}" style="--stop-p:${stopP.toFixed(4)}"></span>`;
    }).join('')}</div><div class="cockpit-effort-thumb" aria-hidden="true"></div></div><div class="cockpit-effort-labels">${levels.map((lv, i) => {
      const stopP = i / (levels.length - 1);
      return `<button type="button" data-effort-pick="${esc(lv)}" data-effort-scope="${scope}" data-effort-label-idx="${i}" style="--stop-p:${stopP.toFixed(4)}" class="${i === idx ? 'is-current' : ''}"${!canEditEffort ? ' disabled' : ''}>${esc(lv)}</button>`;
    }).join('')}</div>${notes.length ? `<div class="cockpit-me-whisper" data-effort-whisper><span class="cockpit-me-whisper-dot" aria-hidden="true"></span><span>${esc(notes.join(' · '))}</span></div>` : ''}${errorsHtml}`;
  }

  private renderModelsSectionHtml(params: {
    scope: 'new' | 'session';
    engine: string;
    options: readonly SessionModelOption[];
    selected: string;
    defaultSub: string;
    allowCustom: boolean;
    customOpen: boolean;
    customDraft: string;
    canEditModel: boolean;
  }): string {
    const { scope, engine, options, selected, defaultSub, allowCustom, customOpen, customDraft, canEditModel } = params;
    const defaultOption = options.find(opt => opt.value === 'default');
    const modelOptions = options.filter(opt => opt.value !== 'default');
    const defaultSelected = selected === 'default';
    const defaultRowHtml = defaultOption
      ? `<button type="button" class="cockpit-picker-option cockpit-me-option-default${defaultSelected ? ' is-selected' : ''}" role="option" aria-selected="${defaultSelected ? 'true' : 'false'}" data-model-pick="default" data-model-scope="${scope}"><span class="cockpit-me-row-left"><span class="cockpit-picker-option-label">默认</span>${defaultSub ? `<span class="cockpit-me-row-sub">${esc(defaultSub)}</span>` : ''}</span><span class="cockpit-me-row-right">${this.renderModelRowCapabilityHtml(defaultOption, engine)}${defaultSelected ? `<span class="cockpit-picker-check">${RAIL_ICONS.check}</span>` : ''}</span></button>`
      : '';
    const listHtml = modelOptions.length
      ? `<div class="cockpit-picker-list cockpit-me-list" data-model-list="${scope}">${modelOptions.map(opt => {
          const active = opt.value === selected;
          return `<button type="button" class="cockpit-picker-option${active ? ' is-selected' : ''}" role="option" aria-selected="${active ? 'true' : 'false'}" data-model-pick="${esc(opt.value)}" data-model-scope="${scope}"><span class="cockpit-picker-option-label">${esc(opt.label)}</span><span class="cockpit-me-row-right">${this.renderModelRowCapabilityHtml(opt, engine)}${active ? `<span class="cockpit-picker-check">${RAIL_ICONS.check}</span>` : ''}</span></button>`;
        }).join('')}</div>`
      : '';
    const customFootHtml = allowCustom
      ? `<div class="cockpit-picker-foot">${customOpen
          ? `<div class="cockpit-picker-custom-row" data-${scope}-model-custom><input type="text" data-${scope}-model-input aria-label="${scope === 'new' ? '自定义模型' : '自定义会话模型'}" value="${esc(customDraft)}" placeholder="${scope === 'new' ? '例如 opus / gpt-5.4' : '输入模型 ID'}" maxlength="160"${!canEditModel ? ' disabled' : ''}><button class="cockpit-custom-model-btn" type="button" data-${scope}-model-confirm aria-label="确认模型"${!canEditModel ? ' disabled' : ''}>${RAIL_ICONS.check}</button><button class="cockpit-custom-model-btn" type="button" data-${scope}-model-cancel aria-label="取消自定义"${!canEditModel ? ' disabled' : ''}>✕</button></div>`
          : `<button type="button" class="cockpit-picker-option cockpit-picker-custom-btn" data-model-pick="__custom__" data-model-scope="${scope}"><span class="cockpit-picker-option-label">自定义模型…</span></button>`
        }</div>`
      : '';
    return `${defaultRowHtml}${listHtml}${customFootHtml}`;
  }

  private renderModelEffortControlHtml(params: {
    scope: 'new' | 'session';
    engine: string;
    options: readonly SessionModelOption[];
    selected: string;
    runtimeValue?: string;
    agentDefault?: string;
    allowCustom: boolean;
    customOpen: boolean;
    customDraft: string;
    canEditModel: boolean;
    effortMeta: ResolvedEffortMeta;
    canEditEffort: boolean;
    appliesNextTurn?: boolean;
    modelPending?: boolean;
    effortPending?: boolean;
    modelError?: string;
    effortError?: string;
    fallbackNotice?: string;
    tooltip: string;
  }): string {
    const {
      scope, engine, options, selected, runtimeValue, agentDefault,
      allowCustom, customOpen, customDraft, canEditModel,
      effortMeta, canEditEffort, appliesNextTurn, modelPending, effortPending,
      modelError, effortError, fallbackNotice, tooltip,
    } = params;
    const engineName = engineLabel(engine);
    const levels = effortMeta.supported;
    const hasAdjustableEffort = levels.length > 1;
    const canOpenEffort = hasAdjustableEffort && canEditEffort;
    const disabled = !canEditModel && !canOpenEffort;
    const open = !disabled && this.modelEffortPopover === scope;

    const defaultSub = this.resolveDefaultModelSub(options, runtimeValue, agentDefault);
    const selectedOpt = options.find(opt => opt.value === selected);
    const modelDisplay = selected === 'default'
      ? (defaultSub || '默认')
      : (selectedOpt?.label || selected);
    const effortActive = effortMeta.active || 'default';
    const effortDisplay = levels.length ? effortActive : (effortMeta.isDefault ? '默认' : effortActive);
    const activeIdx = hasAdjustableEffort ? Math.max(0, levels.indexOf(effortActive)) : 0;
    const syncing = Boolean(modelPending || effortPending);
    const dataAttr = scope === 'session' ? ' data-session-model' : ' data-new-model';
    const hiddenInput = scope === 'new' ? `<input type="hidden" name="model" value="${esc(selected)}">` : '';

    const statusMeta = syncing
      ? (appliesNextTurn ? '下一轮生效' : '同步中…')
      : appliesNextTurn
        ? '下一轮生效'
        : '实时生效';
    const resetDisabled = !canEditEffort || !hasAdjustableEffort || effortMeta.isDefault;
    const modelsCatalogSig = JSON.stringify([options.map(o => [o.value, o.label, o.supportedEfforts?.length ?? 0]), defaultSub, allowCustom, customOpen, canEditModel]);

    const headHtml = `<div class="cockpit-me-head"><span class="cockpit-me-engine"><span class="cockpit-me-engine-dot${syncing ? ' is-syncing' : ''}" aria-hidden="true"></span><span>${esc(engineName)}</span><span class="cockpit-me-engine-meta" data-me-status>· ${esc(statusMeta)}</span></span><button type="button" class="cockpit-effort-reset" data-effort-reset="${scope}" data-effort-is-default="${effortMeta.isDefault ? 'true' : 'false'}" aria-label="恢复默认推理强度" title="恢复默认${effortMeta.defaultEffort ? ` (${effortMeta.defaultEffort})` : ''}"${resetDisabled ? ' disabled' : ''}${!hasAdjustableEffort ? ' hidden' : ''}>恢复默认</button></div>`;
    const modelsSectionHtml = canEditModel
      ? `<div class="cockpit-me-models-section" data-model-popover="${scope}" data-models-sig="${esc(modelsCatalogSig)}" role="listbox" aria-label="选择模型"${open ? '' : ' hidden'}>${this.renderModelsSectionHtml({ scope, engine, options, selected, defaultSub, allowCustom, customOpen, customDraft, canEditModel })}</div>`
      : '';
    const caliperSectionHtml = `<div class="cockpit-me-caliper-section${canEditModel ? ' has-models' : ''}" data-effort-popover="${scope}"${open ? '' : ' hidden'}>${this.renderCaliperSectionHtml({ scope, effortMeta, canEditEffort, appliesNextTurn, modelPending, effortPending, modelError, effortError, fallbackNotice })}</div>`;

    const ticksHtml = this.renderEffortTicksHtml(levels, activeIdx, syncing);
    return `<span class="cockpit-picker-anchor cockpit-me-anchor" data-me-anchor="${scope}">${hiddenInput}<button type="button" class="cockpit-ghost-btn cockpit-me-trigger${open ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}"${dataAttr} data-model-toggle="${scope}" data-model-value="${esc(selected)}" data-effort-value="${esc(effortActive)}" aria-haspopup="dialog" aria-expanded="${open ? 'true' : 'false'}" aria-label="模型与推理强度" title="${esc(tooltip)}"${disabled ? ' disabled' : ''}><span class="cockpit-me-trigger-icon" aria-hidden="true">${RAIL_ICONS.model}</span><span class="cockpit-me-pill-model">${esc(modelDisplay)}</span>${hasAdjustableEffort ? `${ticksHtml}<span class="cockpit-me-pill-effort" data-effort-pill-text>${esc(effortDisplay)}</span>` : ''}</button><div class="cockpit-picker-popover cockpit-me-popover" data-me-popover="${scope}" role="dialog" aria-label="模型与推理强度"${open ? '' : ' hidden'}>${headHtml}${modelsSectionHtml}${caliperSectionHtml}</div></span>`;
  }

  /**
   * 零销毁局部 DOM 补丁：当模型/强度浮层已打开时，按 data-role 就地更新触发器、模型选中态与游标刻度尺，
   * 不再整块重写 controlsEl.innerHTML，彻底消除切模型/SSE 刷新时的闪烁、动画重播与拖动中断。
   */
  private patchModelEffortAnchor(anchor: HTMLElement, params: Parameters<CockpitApp['renderModelEffortControlHtml']>[0]): boolean {
    const {
      scope, engine, options, selected, runtimeValue, agentDefault,
      allowCustom, customOpen, customDraft, canEditModel,
      effortMeta, canEditEffort, appliesNextTurn, modelPending, effortPending,
      modelError, effortError, fallbackNotice, tooltip,
    } = params;
    const popover = anchor.querySelector<HTMLElement>(`[data-me-popover="${scope}"]`);
    const trigger = anchor.querySelector<HTMLButtonElement>(`[data-model-toggle="${scope}"]`);
    if (!popover || !trigger || popover.hidden) return false;
    const levels = effortMeta.supported;
    const hasAdjustableEffort = levels.length > 1;
    const canOpenEffort = hasAdjustableEffort && canEditEffort;
    const disabled = !canEditModel && !canOpenEffort;
    if (disabled || this.modelEffortPopover !== scope) return false;

    const defaultSub = this.resolveDefaultModelSub(options, runtimeValue, agentDefault);
    const selectedOpt = options.find(opt => opt.value === selected);
    const modelDisplay = selected === 'default' ? (defaultSub || '默认') : (selectedOpt?.label || selected);
    const effortActive = effortMeta.active || 'default';
    const effortDisplay = levels.length ? effortActive : (effortMeta.isDefault ? '默认' : effortActive);
    const activeIdx = hasAdjustableEffort ? Math.max(0, levels.indexOf(effortActive)) : 0;
    const syncing = Boolean(modelPending || effortPending);

    // 1. 更新隐藏字段（新建会话表单）与触发器胶囊
    const hidden = anchor.querySelector<HTMLInputElement>('input[type="hidden"][name="model"]');
    if (hidden) hidden.value = selected;
    trigger.dataset.modelValue = selected;
    trigger.dataset.effortValue = effortActive;
    trigger.title = tooltip;
    const pillModel = trigger.querySelector<HTMLElement>('.cockpit-me-pill-model');
    if (pillModel && pillModel.textContent !== modelDisplay) pillModel.textContent = modelDisplay;

    const existingTicks = trigger.querySelector<HTMLElement>('[data-effort-ticks]');
    const existingEffortText = trigger.querySelector<HTMLElement>('[data-effort-pill-text]');
    if (hasAdjustableEffort) {
      if (existingTicks && existingTicks.children.length === levels.length) {
        existingTicks.classList.toggle('is-syncing', syncing);
        for (const bar of existingTicks.querySelectorAll<HTMLElement>('[data-effort-tick-idx]')) {
          bar.classList.toggle('is-on', Number(bar.dataset.effortTickIdx) <= activeIdx);
        }
      } else {
        existingTicks?.remove();
        const ticksHtml = this.renderEffortTicksHtml(levels, activeIdx, syncing);
        if (existingEffortText) existingEffortText.insertAdjacentHTML('beforebegin', ticksHtml);
        else trigger.insertAdjacentHTML('beforeend', ticksHtml);
      }
      if (existingEffortText) {
        if (existingEffortText.textContent !== effortDisplay) existingEffortText.textContent = effortDisplay;
      } else {
        trigger.insertAdjacentHTML('beforeend', `<span class="cockpit-me-pill-effort" data-effort-pill-text>${esc(effortDisplay)}</span>`);
      }
    } else {
      existingTicks?.remove();
      existingEffortText?.remove();
    }

    // 2. 更新顶栏状态点、同步文案与「恢复默认」按钮
    const dot = popover.querySelector<HTMLElement>('.cockpit-me-engine-dot');
    if (dot) dot.classList.toggle('is-syncing', syncing);
    const statusEl = popover.querySelector<HTMLElement>('[data-me-status]');
    const statusMeta = syncing ? (appliesNextTurn ? '下一轮生效' : '同步中…') : appliesNextTurn ? '下一轮生效' : '实时生效';
    if (statusEl) statusEl.textContent = `· ${statusMeta}`;
    const resetBtn = popover.querySelector<HTMLButtonElement>(`[data-effort-reset="${scope}"]`);
    if (resetBtn) {
      resetBtn.hidden = !hasAdjustableEffort;
      resetBtn.dataset.effortIsDefault = effortMeta.isDefault ? 'true' : 'false';
      resetBtn.disabled = !canEditEffort || !hasAdjustableEffort || effortMeta.isDefault;
      resetBtn.title = `恢复默认${effortMeta.defaultEffort ? ` (${effortMeta.defaultEffort})` : ''}`;
    }

    // 3. 更新模型列表（目录结构不变时仅切选中态与勾选图标，保留滚动条与 DOM 节点）
    const modelsSection = popover.querySelector<HTMLElement>(`[data-model-popover="${scope}"]`);
    if (canEditModel && modelsSection) {
      const nextSig = JSON.stringify([options.map(o => [o.value, o.label, o.supportedEfforts?.length ?? 0]), defaultSub, allowCustom, customOpen, canEditModel]);
      if (modelsSection.dataset.modelsSig !== nextSig) {
        const prevScroll = modelsSection.querySelector<HTMLElement>(`[data-model-list="${scope}"]`)?.scrollTop ?? 0;
        modelsSection.dataset.modelsSig = nextSig;
        modelsSection.innerHTML = this.renderModelsSectionHtml({ scope, engine, options, selected, defaultSub, allowCustom, customOpen, customDraft, canEditModel });
        const nextList = modelsSection.querySelector<HTMLElement>(`[data-model-list="${scope}"]`);
        if (nextList && prevScroll > 0) nextList.scrollTop = prevScroll;
      } else {
        for (const row of modelsSection.querySelectorAll<HTMLButtonElement>('button[data-model-pick]')) {
          const val = row.dataset.modelPick!;
          if (val === '__custom__') continue;
          const isSel = val === selected;
          row.classList.toggle('is-selected', isSel);
          row.setAttribute('aria-selected', isSel ? 'true' : 'false');
          const right = row.querySelector<HTMLElement>('.cockpit-me-row-right');
          if (right) {
            const check = right.querySelector('.cockpit-picker-check');
            if (isSel && !check) right.insertAdjacentHTML('beforeend', `<span class="cockpit-picker-check">${RAIL_ICONS.check}</span>`);
            else if (!isSel && check) check.remove();
          }
        }
      }
    } else if (canEditModel !== Boolean(modelsSection)) {
      return false;
    }

    // 4. 更新游标刻度尺区域（档位不变且无报错变化时就地过渡，否则仅替换刻度尺内部）
    const caliperSection = popover.querySelector<HTMLElement>(`[data-effort-popover="${scope}"]`);
    if (!caliperSection) return false;
    const liveTrack = caliperSection.querySelector<HTMLElement>(`[data-effort-track="${scope}"]`);
    const nextNotes = fallbackNotice
      ? fallbackNotice
      : (effortPending || modelPending)
        ? (appliesNextTurn ? '下一轮生效' : '同步中…')
        : appliesNextTurn
          ? 'Codex 变更将在下一轮生效'
          : '';
    const hasErrors = Boolean(modelError || effortError);
    const hadErrors = Boolean(caliperSection.querySelector('.cockpit-effort-error'));
    if (
      hasAdjustableEffort
      && liveTrack
      && liveTrack.dataset.effortLevels === levels.join(',')
      && (liveTrack.dataset.effortDisabled === 'true') === !canEditEffort
      && !hasErrors && !hadErrors
    ) {
      const progress = activeIdx / (levels.length - 1);
      this.applyEffortVisual(liveTrack, levels, progress, activeIdx, effortMeta.isDefault);
      const whisperEl = caliperSection.querySelector<HTMLElement>('[data-effort-whisper]');
      if (nextNotes) {
        if (whisperEl) {
          const span = whisperEl.querySelector<HTMLElement>('span:last-child');
          if (span) span.textContent = nextNotes;
        } else {
          caliperSection.insertAdjacentHTML('beforeend', `<div class="cockpit-me-whisper" data-effort-whisper><span class="cockpit-me-whisper-dot" aria-hidden="true"></span><span>${esc(nextNotes)}</span></div>`);
        }
      } else {
        whisperEl?.remove();
      }
    } else {
      caliperSection.innerHTML = this.renderCaliperSectionHtml({ scope, effortMeta, canEditEffort, appliesNextTurn, modelPending, effortPending, modelError, effortError, fallbackNotice });
    }
    return true;
  }

  private buildNewModelEffortParams(agent: CockpitAgent | undefined, disabled: boolean): Parameters<CockpitApp['renderModelEffortControlHtml']>[0] {
    const engine = agent?.engine ?? 'claude-code';
    const engineName = engineLabel(engine);
    const allowCustom = agent?.allowCustomModel ?? engine !== 'agy';
    const options = effectiveAgentModels(agent, this.newModel);
    const effortMeta = resolveModelEffortMeta(options, this.newModel, this.newEffort);
    const tooltipParts = [`${engineName} 模型`];
    if (effortMeta.supported.length > 1) {
      tooltipParts.push(`推理强度：${effortMeta.active}${effortMeta.isDefault ? '（默认）' : ''}`);
    }
    if (engine === 'codex') tooltipParts.push('下一轮生效');
    return {
      scope: 'new',
      engine,
      options,
      selected: this.newModel,
      agentDefault: agent?.defaultModel,
      allowCustom,
      customOpen: this.newCustomModelOpen,
      customDraft: this.newCustomModelDraft,
      canEditModel: !disabled,
      effortMeta,
      canEditEffort: !disabled,
      appliesNextTurn: engine === 'codex',
      fallbackNotice: this.effortFallbackNotice,
      tooltip: tooltipParts.join(' · '),
    };
  }

  private renderNewModelEffortControl(agent: CockpitAgent | undefined, disabled: boolean): string {
    return this.renderModelEffortControlHtml(this.buildNewModelEffortParams(agent, disabled));
  }

  private syncNewModelControl(force = false): void {
    if (this.effortDrag?.scope === 'new') return;
    const wrap = this.root.querySelector<HTMLElement>('[data-new-model-wrap]');
    if (!wrap) return;
    if (!force && this.newCustomModelOpen && document.activeElement?.closest?.('[data-new-model-custom]')) {
      return;
    }
    const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
    const disabled = !this.online || this.busy || !this.data?.available || !this.data.agents.length;
    const key = this.newModelControlKey(agent, disabled);
    if (force || wrap.dataset.modelKey !== key) {
      const params = this.buildNewModelEffortParams(agent, disabled);
      const existingAnchor = wrap.querySelector<HTMLElement>('[data-me-anchor="new"]');
      if (existingAnchor && this.patchModelEffortAnchor(existingAnchor, params)) {
        wrap.dataset.modelKey = key;
        this.positionModelEffortPopover('new');
        return;
      }
      const prevScroll = wrap.querySelector<HTMLElement>('[data-model-list="new"]')?.scrollTop ?? 0;
      wrap.dataset.modelKey = key;
      wrap.innerHTML = this.renderModelEffortControlHtml(params);
      const nextList = wrap.querySelector<HTMLElement>('[data-model-list="new"]');
      if (nextList && prevScroll > 0) nextList.scrollTop = prevScroll;
      if (this.modelEffortPopover === 'new') this.positionModelEffortPopover('new');
    }
  }

  private canEditSessionControls(item: CockpitItem): boolean {
    if (!this.online || this.busy || item.workItem.archivedAt) return false;
    if (item.stage.status === 'claimed') return true;
    if (item.session.hibernated) return Boolean(item.session.resume?.available);
    return item.session.state === 'interrupted'
      && (item.stage.status === 'needs_attention' || item.stage.status === 'failed')
      && Boolean(item.session.resume?.available || item.session.restart?.available);
  }

  private buildSessionModelEffortParams(item: CockpitItem, agent: CockpitAgent | undefined, sessionEngine: string): Parameters<CockpitApp['renderModelEffortControlHtml']>[0] | null {
    const model = item.session.model;
    const engineName = engineLabel(sessionEngine);
    const options = sessionModelOptions(model, agent);
    const selected = model?.requested?.trim() || 'default';
    const effortMeta = resolveModelEffortMeta(options, selected, item.session.effort?.requested, item.session.effort, {
      modelPending: Boolean(model?.pending),
    });
    const canEditBase = this.canEditSessionControls(item);
    const canEditEffort = canEditBase && item.session.effort?.switchable !== false;
    if (!model) {
      if (effortMeta.supported.length > 1 && canEditEffort) {
        return {
          scope: 'session',
          engine: sessionEngine,
          options,
          selected: 'default',
          allowCustom: false,
          customOpen: false,
          customDraft: '',
          canEditModel: false,
          effortMeta,
          canEditEffort,
          appliesNextTurn: Boolean(item.session.effort?.appliesNextTurn || sessionEngine === 'codex'),
          effortPending: item.session.effort?.pending,
          effortError: item.session.effort?.error,
          fallbackNotice: this.effortFallbackNotice,
          tooltip: `${engineName} · 推理强度：${effortMeta.active}`,
        };
      }
      return null;
    }
    if (!model.switchable && !(model.options?.length)) {
      if (effortMeta.supported.length > 1 && canEditEffort) {
        return {
          scope: 'session',
          engine: sessionEngine,
          options,
          selected,
          runtimeValue: model.value,
          agentDefault: agent?.defaultModel,
          allowCustom: false,
          customOpen: false,
          customDraft: '',
          canEditModel: false,
          effortMeta,
          canEditEffort,
          appliesNextTurn: Boolean(item.session.effort?.appliesNextTurn || sessionEngine === 'codex'),
          modelPending: model.pending,
          effortPending: item.session.effort?.pending,
          modelError: model.error,
          effortError: item.session.effort?.error,
          fallbackNotice: this.effortFallbackNotice,
          tooltip: `${engineName} · ${model.value || '默认'} · 推理强度：${effortMeta.active}`,
        };
      }
      return null;
    }
    const hint = formatSessionModelHint(model);
    const canEditModel = canEditBase && Boolean(model.switchable);
    const allowCustom = agent?.allowCustomModel ?? sessionEngine !== 'agy';
    const disabledReason = !canEditModel
      ? (item.session.state === 'accepted'
        ? '会话已验收结束，不可更改'
        : item.workItem.archivedAt
          ? '会话已归档，请先取消归档'
          : item.session.state === 'elsewhere'
            ? '会话在别处继续，请先接回'
            : item.session.state === 'interrupted' && !item.session.resume?.available && !item.session.restart?.available
              ? (item.session.restart?.reason ?? item.session.resume?.reason ?? '会话当前无法恢复，暂不可更改配置')
              : '当前状态暂不可切换模型')
      : '';
    const tooltip = [
      `${engineName} 模型`,
      effortMeta.supported.length > 1 ? `推理强度：${effortMeta.active}${effortMeta.isDefault ? '（默认）' : ''}` : '',
      disabledReason || hint.note,
      model.value ? `生效：${model.value}` : '',
    ].filter(Boolean).join(' · ');
    const customOpen = this.headerCustomModel.workItemId === item.workItem.id && this.headerCustomModel.open && canEditModel;
    return {
      scope: 'session',
      engine: sessionEngine,
      options,
      selected,
      runtimeValue: model.value,
      agentDefault: agent?.defaultModel,
      allowCustom,
      customOpen,
      customDraft: this.headerCustomModel.draft,
      canEditModel,
      effortMeta,
      canEditEffort,
      appliesNextTurn: Boolean(item.session.effort?.appliesNextTurn || model.appliesNextTurn || sessionEngine === 'codex'),
      modelPending: model.pending,
      effortPending: item.session.effort?.pending,
      modelError: model.error,
      effortError: item.session.effort?.error,
      fallbackNotice: this.effortFallbackNotice,
      tooltip,
    };
  }

  private renderSessionModelEffortControl(item: CockpitItem, agent: CockpitAgent | undefined, sessionEngine: string): string {
    const params = this.buildSessionModelEffortParams(item, agent, sessionEngine);
    if (params) return this.renderModelEffortControlHtml(params);
    const model = item.session.model;
    if (!model) return sessionEngine === 'agy' ? `<span class="cockpit-pill-static" title="当前会话未通过 ACP 报告模型">ACP 未报告模型</span>` : '';
    if (sessionEngine === 'agy' && model.value) return `<span class="cockpit-pill-static" title="Antigravity ACP 当前会话报告的模型">ACP 模型 ${esc(model.value)}</span>`;
    if (model.value) return `<span class="cockpit-pill-static" title="当前会话模型">${esc(model.value)}</span>`;
    return '';
  }

  /** 读这个核心上折叠了的项目组（偏好按核心地址分开存） */
  private static loadCollapsedProjects(baseUrl: string): string[] {
    const map = loadPreference<Record<string, unknown>>('collapsedProjects', {});
    const list = map && typeof map === 'object' ? map[baseUrl] : undefined;
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
  }
  private saveCollapsedProjects(): void {
    const prev = loadPreference<Record<string, string[]>>('collapsedProjects', {});
    const next = { ...(prev && typeof prev === 'object' ? prev : {}), [this.client.baseUrl]: [...this.collapsedProjects] };
    savePreference('collapsedProjects', next);
  }
  private static loadRememberedWorkspaceMode(projectId: string): WorkspaceMode | undefined {
    const map = loadPreference<Record<string, unknown>>('workspaceModes', {});
    const saved = map && typeof map === 'object' ? map[projectId] : undefined;
    return saved === 'local' || saved === 'worktree' ? saved : undefined;
  }

  private static rememberWorkspaceMode(projectId: string, mode: WorkspaceMode): void {
    const prev = loadPreference<Record<string, WorkspaceMode>>('workspaceModes', {});
    const next = prev && typeof prev === 'object' ? { ...prev, [projectId]: mode } : { [projectId]: mode };
    savePreference('workspaceModes', next);
  }

  private bumpSessionDraftRev(workItemId: string): number {
    const next = (this.sessionDraftRev.get(workItemId) ?? 0) + 1;
    this.sessionDraftRev.set(workItemId, next);
    return next;
  }

  private setSessionDraft(workItemId: string, value: string): void {
    const prev = this.drafts.get(workItemId) ?? '';
    this.drafts.set(workItemId, value);
    if (value !== prev) this.bumpSessionDraftRev(workItemId);
  }

  private canAttachInComposer(composer: Element | null): boolean {
    if (!composer) return false;
    const scope = this.composerScope(composer);
    if (!scope) return false;
    if (scope === 'new') {
      return Boolean(this.online && !this.busy && this.data?.available && this.newAgents().length > 0);
    }
    const trigger = composer.querySelector<HTMLButtonElement>('[data-composer-add-toggle="session"]');
    return Boolean(trigger && !trigger.disabled);
  }

  private patchComposerAddWrap(addWrap: HTMLElement, state: ComposerAddControlState, key: string): void {
    if (addWrap.dataset.addKey === key) return;
    const activeEl = document.activeElement && addWrap.contains(document.activeElement)
      ? document.activeElement as HTMLElement
      : null;
    const focusSelector = activeEl?.hasAttribute('data-composer-add-toggle') ? `[data-composer-add-toggle="${state.scope}"]`
      : activeEl?.hasAttribute('data-attach') ? `[data-composer-add-popover="${state.scope}"] [data-attach]`
      : activeEl?.hasAttribute('data-composer-add-goal') ? `[data-composer-add-goal="${state.scope}"]`
      : null;
    addWrap.dataset.addKey = key;
    addWrap.innerHTML = composerAddControlHtml(state);
    if (!focusSelector || state.disabled) return;
    if (state.open) {
      const target = addWrap.querySelector<HTMLButtonElement>(focusSelector);
      if (target && !target.disabled) {
        target.focus({ preventScroll: true });
      } else {
        const fallback = addWrap.querySelector<HTMLButtonElement>(`[data-composer-add-popover="${state.scope}"] [role^="menuitem"]:not(:disabled)`)
          ?? addWrap.querySelector<HTMLButtonElement>(`[data-composer-add-toggle="${state.scope}"]`);
        if (fallback && !fallback.disabled) fallback.focus({ preventScroll: true });
      }
    } else if (focusSelector === `[data-composer-add-toggle="${state.scope}"]`) {
      addWrap.querySelector<HTMLButtonElement>(focusSelector)?.focus({ preventScroll: true });
    }
  }

  private positionComposerAddPopover(scope: ComposerAddScope): void {
    const popover = this.root.querySelector<HTMLElement>(`[data-composer-add-popover="${scope}"]`);
    if (!popover || popover.hidden) return;
    const composer = popover.closest<HTMLElement>('.cockpit-composer');
    if (!composer) return;
    this.observeComposerForPopovers(composer);
    const rect = composer.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const dock = scope === 'session'
      ? composer.closest('.session-compose-wrap')?.querySelector<HTMLElement>('[data-goal-dock]')
      : null;
    const dockVisible = Boolean(dock && !dock.closest('[hidden]'));
    const dockRect = dockVisible ? dock!.getBoundingClientRect() : null;
    const anchorTop = dockRect && dockRect.height > 0 ? Math.min(rect.top, dockRect.top) : rect.top;
    const vw = typeof window !== 'undefined' ? (window.innerWidth || document.documentElement.clientWidth || 0) : 0;
    const vh = typeof window !== 'undefined' ? (window.innerHeight || document.documentElement.clientHeight || 0) : 0;
    const width = vw > 0 ? Math.min(rect.width, Math.max(240, vw - 24)) : rect.width;
    const left = vw > 0 ? Math.max(12, Math.min(rect.left, vw - 12 - width)) : rect.left;
    popover.style.maxHeight = '';
    popover.style.width = `${Math.round(width)}px`;
    const naturalHeight = popover.scrollHeight || popover.offsetHeight || 132;
    const minSlotHeight = 56;
    const availableAbove = Math.max(0, anchorTop - 20);
    const availableBelow = vh > 0 ? Math.max(0, vh - 12 - (rect.bottom + 8)) : 0;
    let top: number;
    if (availableAbove >= naturalHeight) {
      popover.dataset.placement = 'above';
      popover.style.transformOrigin = 'bottom center';
      top = anchorTop - naturalHeight - 8;
    } else if (availableBelow >= naturalHeight) {
      popover.dataset.placement = 'below';
      popover.style.transformOrigin = 'top center';
      top = rect.bottom + 8;
    } else if (availableAbove >= minSlotHeight && availableAbove >= availableBelow) {
      const capped = Math.floor(availableAbove);
      popover.dataset.placement = 'above';
      popover.style.transformOrigin = 'bottom center';
      popover.style.maxHeight = `${capped}px`;
      top = Math.max(12, anchorTop - capped - 8);
    } else if (availableBelow >= minSlotHeight) {
      const capped = Math.floor(availableBelow);
      popover.dataset.placement = 'below';
      popover.style.transformOrigin = 'top center';
      popover.style.maxHeight = `${capped}px`;
      top = rect.bottom + 8;
    } else {
      // 上下两侧均不足以展示一行菜单：切为带限高滚动的独立浮动选择面板（优先置于 Dock 下方，避免覆盖 Dock）
      const dockBottom = dockRect && dockRect.height > 0
        ? (typeof dockRect.bottom === 'number' && dockRect.bottom > dockRect.top ? dockRect.bottom : dockRect.top + dockRect.height)
        : 0;
      const minTopBelowDock = dockBottom > 0 ? Math.round(dockBottom + 8) : 12;
      const belowDockSpace = vh > 0 ? Math.max(0, vh - 12 - minTopBelowDock) : 0;
      popover.dataset.placement = 'sheet';
      if (belowDockSpace >= minSlotHeight) {
        const cap = Math.floor(belowDockSpace);
        const renderedH = Math.min(naturalHeight, cap);
        popover.style.transformOrigin = 'bottom center';
        popover.style.maxHeight = `${cap}px`;
        const preferredTop = Math.round(rect.bottom - 48 - renderedH);
        top = Math.max(minTopBelowDock, Math.min(preferredTop, vh - 12 - renderedH));
      } else {
        const cap = vh > 0 ? Math.max(48, Math.floor(vh - 24)) : Math.max(48, Math.floor(naturalHeight));
        const renderedH = Math.min(naturalHeight, cap);
        popover.style.transformOrigin = 'center center';
        popover.style.maxHeight = `${cap}px`;
        top = Math.max(12, ((vh || renderedH + 24) - renderedH) / 2);
      }
    }
    applyFixedViewportCoords(popover, { left, top }, { width: vw, height: vh });
  }

  private closeComposerAddPopover(restoreFocus = false): void {
    const scope = this.composerAddPopover;
    if (!scope) return;
    this.composerAddPopover = null;
    if (scope === 'new') this.syncNewGoalControl();
    else if (this.current) this.syncSessionComposerAddAndGoal(this.current);
    else this.render();
    if (restoreFocus) {
      this.root.querySelector<HTMLButtonElement>(`[data-composer-add-toggle="${scope}"]`)?.focus();
    }
  }

  private syncNewGoalControl(): void {
    const addWrap = this.root.querySelector<HTMLElement>('[data-composer-add-wrap="new"]');
    const chipWrap = this.root.querySelector<HTMLElement>('[data-new-goal-wrap]');
    const selectedAgent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
    const goalSupported = supportsGoalMode(selectedAgent?.capabilities);
    const disabled = !this.online || this.busy || !this.data?.available || !this.newAgents().length;
    if (disabled && this.composerAddPopover === 'new') this.composerAddPopover = null;
    const leadingGoal = parseLeadingGoalCommand(this.newGoal);
    const active = goalSupported && (this.newGoalMode || leadingGoal?.action === 'set');
    const open = !disabled && this.composerAddPopover === 'new';
    const placeholder = active
      ? '输入目标与验收标准，Agent 将持续推进直至达成…'
      : '描述要做的改动、排查的问题，或输入 / 调用技能与命令…';
    const editor = this.root.querySelector<HTMLElement>('[data-composer-editor="new"]');
    if (editor && editor.dataset.placeholder !== placeholder) editor.dataset.placeholder = placeholder;
    const mirror = this.root.querySelector<HTMLTextAreaElement>('#cockpit-new-goal');
    if (mirror && mirror.placeholder !== placeholder) mirror.placeholder = placeholder;
    const attachInput = this.root.querySelector<HTMLInputElement>('[data-session-new] [data-attach-input]');
    if (attachInput) attachInput.disabled = disabled;
    if (addWrap) {
      const addKey = JSON.stringify([open, disabled, active, goalSupported]);
      this.patchComposerAddWrap(addWrap, {
        scope: 'new',
        open,
        disabled,
        goalArmed: active,
        goalSupported,
      }, addKey);
      if (open) this.positionComposerAddPopover('new');
    }
    if (chipWrap) {
      const chipKey = JSON.stringify([active, disabled, goalSupported]);
      if (chipWrap.dataset.goalControlKey !== chipKey) {
        chipWrap.dataset.goalControlKey = chipKey;
        chipWrap.innerHTML = composerGoalActiveChipHtml({ scope: 'new', active, disabled });
        chipWrap.hidden = !active;
      }
    }
  }

  private isSessionGoalActiveExisting(item: CockpitItem): boolean {
    return Boolean(item.session.goal && item.session.goal.status !== 'complete');
  }

  private isSessionGoalArmed(item: CockpitItem): boolean {
    if (this.switchTargets.has(item.workItem.id)) return false;
    if (this.sessionGoalArmed.has(item.workItem.id)) return true;
    if (this.isSessionGoalActiveExisting(item)) return false;
    const draft = this.drafts.get(item.workItem.id) ?? '';
    return parseLeadingGoalCommand(draft)?.action === 'set';
  }

  /**
   * Agent 停下来等你回答（问你 / 等你），且现在就能回复：回复输入框描强调色边。
   * 准备交接、准备设目标时输入框写的是别的内容，不提示；已归档、离线或忙时输入停用，也不提示。
   */
  private sessionAwaitsReply(item: CockpitItem, replyDisabled: boolean): boolean {
    const { state } = item.session;
    return !replyDisabled
      && !item.workItem.archivedAt
      && (state === 'question' || state === 'waiting')
      && !this.switchTargets.get(item.workItem.id)
      && !this.isSessionGoalArmed(item);
  }
  private sessionReplyPlaceholder(item: CockpitItem, engine: string, canWakeReply: boolean): string {
    const { session } = item;
    const armed = this.switchTargets.get(item.workItem.id);
    if (armed) {
      const targetAgent = this.agentsForItem(item).find(candidate => candidate.id === armed.agentId);
      const native = armed.mode === 'inplace' ? item.session.nativeAgents?.[armed.agentId] : undefined;
      const options = effectiveAgentModels(targetAgent, armed.modelChoice !== '__native__' ? armed.modelChoice : native?.model);
      const spec = formatHandoffSelectionSpec({
        options,
        modelChoice: armed.modelChoice,
        effortChoice: armed.effortChoice,
        native,
        agentDefaultModel: targetAgent?.defaultModel,
      });
      const targetName = this.agentName(armed.agentId);
      const prefix = spec ? `写给 ${targetName}（${spec}）` : `写给 ${targetName} `;
      return armed.mode === 'fork' ? `${prefix}的独立核对要求（可选）` : `${prefix}的交接要求（可选）`;
    }
    if (this.isSessionGoalArmed(item)) return '输入目标与验收标准，发送后将持续推进直至达成…';
    const restartActionLabel = session.restart?.kind === 'switch' ? '重试交接' : '重新开始';
    return session.state === 'accepted'
      ? '这个会话已经验收'
      : item.workItem.archivedAt
        ? (session.resume?.available
          ? '会话已归档，可取消归档或点上方「接着这次会话」继续'
          : session.restart?.available
            ? `会话已归档，可取消归档或点上方「${restartActionLabel}」继续`
            : '会话已归档，可先取消归档查看记录')
        : session.fault?.recoverable && isProviderRejection(session.fault.kind)
          ? session.fault.kind === 'model_unavailable' ? '换用可用模型后，发消息继续…'
            : session.fault.kind === 'client_not_allowed' ? '选择支持当前客户端的渠道后，发消息继续…'
              : '请先检查访问权限，再发消息继续…'
        : session.state === 'review'
          ? '验收不通过？写下要它再做什么'
          : session.state === 'question' || session.state === 'waiting'
            ? '回答它'
            : session.state === 'interrupted'
              ? (session.fault?.recoverable
                ? (session.fault.kind === 'network'
                  ? '网络恢复后直接发消息继续，或点上方消息旁的「重试」…'
                  : session.fault.kind === 'auth'
                    ? '切换或修复账号后直接发消息继续，或点上方「重试」…'
                    : '切换账号或稍后直接发消息继续…')
                : canWakeReply
                  ? (session.hibernated ? '发消息自动唤醒并继续…' : '直接发消息自动续接，或点上方「接着这次会话」…')
                  : session.restart?.available
                    ? (session.restart.kind === 'switch'
                      ? '交接未建立成功，可先切换模型后点上方「重试交接」'
                      : '会话未建立成功，可先切换模型后点上方「重新开始」')
                    : '会话已中断，暂无法直接恢复')
              : engine === 'agy' ? '下一轮要它做什么？当前轮完成后开始…' : '追加要求，它做完当前这一步后看到…';
  }

  private syncSessionComposerAddAndGoal(item: CockpitItem, opts?: { replyDisabled?: boolean; canWakeReply?: boolean; engine?: string }): void {
    const id = item.workItem.id;
    const refs = this.getSessionRefs(id);
    const content = this.getShellRefs()?.content ?? this.root.querySelector<HTMLElement>('[data-cockpit-content]');
    const addWrap = refs?.composerAddWrap ?? content?.querySelector<HTMLElement>('[data-composer-add-wrap="session"]');
    const chipWrap = refs?.sessionGoalChip ?? content?.querySelector<HTMLElement>('[data-session-goal-chip]');
    const input = refs?.input ?? content?.querySelector<HTMLTextAreaElement>('[name="input"]');
    const replyEditor = refs ? refs.replyEditor : content?.querySelector<HTMLElement>('[data-composer-editor="session"]');

    const existingGoal = this.isSessionGoalActiveExisting(item) && item.session.goal
      ? { status: item.session.goal.status, objective: item.session.goal.objective }
      : undefined;
    const switchArmed = this.switchTargets.has(id);
    if (switchArmed && this.sessionGoalArmed.delete(id)) this.bumpSessionDraftRev(id);

    const canWakeReply = opts?.canWakeReply ?? this.canSessionWakeReply(item);
    const disabled = opts?.replyDisabled ?? (!this.online || (!canWakeReply && item.stage.status !== 'claimed') || item.session.state === 'elsewhere' || this.busy);
    if (disabled && this.composerAddPopover === 'session') this.composerAddPopover = null;
    const curAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const curAgent = this.data?.agents.find(candidate => candidate.id === curAgentId);
    const goalSupported = supportsGoalMode(curAgent?.capabilities);
    const goalArmed = goalSupported && !switchArmed && this.isSessionGoalArmed(item);
    const open = !disabled && this.composerAddPopover === 'session';
    const goalDisabledReason = switchArmed ? '交接中不可用' : undefined;

    const attachInput = refs ? refs.attachInput : content?.querySelector<HTMLInputElement>('[data-session-compose] [data-attach-input]');
    if (attachInput && attachInput.disabled !== disabled) attachInput.disabled = disabled;

    if (addWrap) {
      const addKey = JSON.stringify([open, disabled, goalArmed, goalSupported, existingGoal?.status ?? '', existingGoal?.objective ?? '', goalDisabledReason ?? '']);
      this.patchComposerAddWrap(addWrap, {
        scope: 'session',
        open,
        disabled,
        goalArmed,
        existingGoal,
        goalDisabledReason,
        goalSupported,
      }, addKey);
      if (open) this.positionComposerAddPopover('session');
    }
    if (chipWrap) {
      const chipKey = JSON.stringify([goalArmed, disabled]);
      if (chipWrap.dataset.goalControlKey !== chipKey) {
        chipWrap.dataset.goalControlKey = chipKey;
        chipWrap.innerHTML = composerGoalActiveChipHtml({ scope: 'session', active: goalArmed, disabled });
        chipWrap.hidden = !goalArmed;
      }
    }
    const engine = opts?.engine ?? this.sessionEngineOf(item);
    const placeholder = this.sessionReplyPlaceholder(item, engine, canWakeReply);
    if (input && input.placeholder !== placeholder) input.placeholder = placeholder;
    if (replyEditor && replyEditor.dataset.placeholder !== placeholder) replyEditor.dataset.placeholder = placeholder;
  }

  private focusComposerEditorEnd(scope: ComposerAddScope): void {
    const editor = this.root.querySelector<HTMLElement>(`[data-composer-editor="${scope}"]`);
    if (editor) {
      editor.focus({ preventScroll: true });
      const len = readComposerValue(editor).length;
      setComposerSelection(editor, len, len);
      return;
    }
    const fallback = scope === 'new'
      ? this.root.querySelector<HTMLTextAreaElement>('[data-session-new] textarea[name="goal"]')
      : this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea[name="input"]');
    fallback?.focus({ preventScroll: true });
  }

  private clearComposerGoal(scope: ComposerAddScope): void {
    if (!this.online || this.busy) return;
    if (scope === 'new') {
      const leadingGoal = parseLeadingGoalCommand(this.newGoal);
      this.newGoalMode = false;
      if (leadingGoal?.action === 'set') {
        this.newGoal = leadingGoal.objective;
        const editor = this.root.querySelector<HTMLElement>('[data-composer-editor="new"]');
        if (editor) {
          setComposerValue(editor, this.newGoal, this.slashCtrl.skillsForScope('new'), { forceAll: true });
          resetComposerUndo(editor, this.newGoal);
        }
        const mirror = this.root.querySelector<HTMLTextAreaElement>('#cockpit-new-goal');
        if (mirror) mirror.value = this.newGoal;
      }
      this.composerAddPopover = null;
      this.syncNewGoalControl();
      this.focusComposerEditorEnd('new');
      return;
    }
    const item = this.current;
    if (!item) return;
    const id = item.workItem.id;
    const draft = this.drafts.get(id) ?? '';
    const leadingGoal = parseLeadingGoalCommand(draft);
    this.sessionGoalArmed.delete(id);
    this.bumpSessionDraftRev(id);
    if (leadingGoal?.action === 'set') {
      this.drafts.set(id, leadingGoal.objective);
      const editor = this.root.querySelector<HTMLElement>('[data-composer-editor="session"]');
      if (editor) {
        setComposerValue(editor, leadingGoal.objective, this.slashCtrl.skillsForScope('session'), { forceAll: true });
        resetComposerUndo(editor, leadingGoal.objective);
      }
      const mirror = this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea[name="input"]');
      if (mirror) mirror.value = leadingGoal.objective;
    }
    this.composerAddPopover = null;
    if (this.error) {
      this.error = '';
      this.render();
    } else {
      this.syncSessionComposerAddAndGoal(item);
      this.syncPrimaryButton();
    }
    this.focusComposerEditorEnd('session');
  }

  private toggleComposerGoal(scope: ComposerAddScope): void {
    if (!this.online || this.busy) return;
    if (scope === 'new') {
      const leadingGoal = parseLeadingGoalCommand(this.newGoal);
      const wasActive = this.newGoalMode || leadingGoal?.action === 'set';
      if (wasActive) {
        this.clearComposerGoal('new');
        return;
      }
      this.newGoalMode = true;
      this.composerAddPopover = null;
      this.syncNewGoalControl();
      this.focusComposerEditorEnd('new');
      return;
    }
    const item = this.current;
    if (!item) return;
    const id = item.workItem.id;
    if (this.switchTargets.has(id)) return;
    if (this.isSessionGoalActiveExisting(item)) {
      this.composerAddPopover = null;
      this.goalExpanded.set(id, true);
      this.goalNotices.delete(id);
      this.render();
      this.root.querySelector<HTMLElement>('[data-goal-dock] [data-goal-edit-open], [data-goal-dock] [data-goal-expand]')?.focus({ preventScroll: true });
      return;
    }
    const draft = this.drafts.get(id) ?? '';
    const leadingGoal = parseLeadingGoalCommand(draft);
    const wasActive = this.sessionGoalArmed.has(id) || leadingGoal?.action === 'set';
    if (wasActive) {
      this.clearComposerGoal('session');
      return;
    }
    this.sessionGoalArmed.add(id);
    this.bumpSessionDraftRev(id);
    this.composerAddPopover = null;
    if (this.error) {
      this.error = '';
      this.render();
    } else {
      this.syncSessionComposerAddAndGoal(item);
      this.syncPrimaryButton();
    }
    this.focusComposerEditorEnd('session');
  }

  private supportsCollaborationV3(): boolean {
    return this.coreHealth?.capabilities?.collaborationV3 === true;
  }

  private panelFor(scope: Scope): CollaborationPanel {
    const key = (scope === 'session' ? this.current?.stage.id : this.newProject()?.id) ?? '';
    if (this.collabPanel?.key !== key || this.collabPanel.scope !== scope) this.collabPanel = new CollaborationPanel(scope, key);
    return this.collabPanel;
  }

  private v3Policy(scope: Scope): SessionCollaborationPolicyInput {
    if (scope === 'session') return this.current?.session.collaboration?.policy ?? { enabled: false };
    const key = this.newProject()?.id ?? '';
    if (!this.newCollabPolicies.has(key)) {
      const defaults = loadPreference<Record<string,SessionCollaborationPolicyInput>>('collaborationDefaults', {});
      this.newCollabPolicies.set(key, newPolicy(defaults[`${this.client.baseUrl}:${key}`] ?? { enabled: false }));
    }
    return this.newCollabPolicies.get(key)!;
  }

  private saveCollabDefault(projectId: string, policy: SessionCollaborationPolicyInput): void {
    const defaults = loadPreference<Record<string,SessionCollaborationPolicyInput>>('collaborationDefaults', {});
    const next = newPolicy(policy);
    savePreference('collaborationDefaults', { ...defaults, [`${this.client.baseUrl}:${projectId}`]: next });
    this.newCollabPolicies.set(projectId, next);
  }

  private renderV3Panel(slot: HTMLElement, panel: CollaborationPanel, sheet = false): void {
    const open = this.collabPopoverScope === panel.scope;
    const p = this.v3Policy(panel.scope);
    const html = sheet ? panel.html(p, this.collaborationPresets, true)
      : settingsButtons(p,panel.scope,open,panel,this.collaborationPresets,this.busy || !this.online);
    const selector = sheet ? '.cv-sheet' : '.cv-popover';
    const old = slot.querySelector<HTMLElement>(selector);
    const current = slot.querySelector<HTMLElement>('[data-cv-settings]')?.dataset.cvSettings;
    const sig = contentSignature(html);
    if (slot.dataset.cvKey === sig && slot.querySelector(sheet ? '.cv-sheet' : '.cv-buttons')) return;
    const focused = document.activeElement as HTMLInputElement | null;
    const restore = focused && slot.contains(focused) && focused.dataset.cvEdit ? focused : undefined;
    slot.dataset.cvKey = sig;
    slot.innerHTML = html;
    const el = slot.querySelector<HTMLElement>(selector);
    if (!sheet && open) this.positionCollabPopover(panel.scope);
    if (el && current === slot.querySelector<HTMLElement>('[data-cv-settings]')?.dataset.cvSettings) {
      el.scrollTop = old?.scrollTop ?? 0;
      if (restore) [...el.querySelectorAll<HTMLInputElement>('[data-cv-edit]')].find(e => e.dataset.cvEdit === restore.dataset.cvEdit && (e.tagName === 'SELECT' || e.value === restore.value))?.focus({ preventScroll: true });
    }
  }

  private refreshPanel(panel: CollaborationPanel): void {
    if (panel !== this.collabPanel) return;
    if (panel.scope === 'new') this.syncNewCollabControl();
    else if (this.current?.stage.id === panel.key) {
      const slot = this.root.querySelector<HTMLElement>('[data-session-collab]');
      if (slot) this.renderSessionCollabControl(this.current, slot);
      const tab = activeWorkbenchTab(this.workbench);
      if (tab?.kind === 'collab_timeline' && tab.settings || tab?.kind === 'delegation') this.renderWorkbench();
    }
  }

  private async loadCollabRoutes(panel: CollaborationPanel): Promise<void> {
    if (panel.loading || !panel.key) return;
    panel.loading = true;
    panel.error = '';
    this.refreshPanel(panel);
    try {
      const query = panel.scope === 'new' ? { projectId: panel.key } : { stageId: panel.key };
      const { routes } = await this.client.collaborationRoutes(query);
      panel.routes = routes;
    } catch (err) { panel.error = (err as Error).message; panel.routes = []; }
    finally { panel.loading = false; this.refreshPanel(panel); }
  }

  private openCollabSettings(scope: Scope, page: 'root' | 'review' | 'all'): void {
    const panel = this.panelFor(scope);
    const openingSheet = page === 'all' && scope === 'session' && this.current;
    const same = this.collabPopoverScope === scope && panel.page === page;
    this.closeComposerAddPopover();
    panel.page = page;
    this.collabPopoverScope = openingSheet || same ? null : scope;
    if (openingSheet) {
      this.setWorkbenchState(upsertWorkbenchTab(this.workbench, { id: 'collab:settings', kind: 'collab_timeline', settings: true, parentWorkItemId: openingSheet.workItem.id }));
    } else if (scope === 'session') this.forceCloseTab('collab:settings');
    if (!same) {
      void this.ensureCollabPresetsLoaded();
      void this.loadCollabRoutes(panel);
    }
    this.refreshPanel(panel);
    if (!same) this.root.querySelector<HTMLElement>('[data-cv-settings] .cv-title button')?.focus({ preventScroll: true });
  }

  private leaveCollabPage(panel: CollaborationPanel, close = false): void {
    const from = panel.page;
    if (close || from === 'root' || from === 'review') {
      this.collabPopoverScope = null;
      this.refreshPanel(panel);
      this.root.querySelector<HTMLElement>(`[data-collab-control="${panel.scope}"] [data-cv-open="${from === 'review' ? 'review' : 'root'}"]`)?.focus({ preventScroll: true });
      return;
    }
    panel.back();
    this.refreshPanel(panel);
    const backTo = [...this.root.querySelectorAll<HTMLElement>('.cv-popover [data-cv-agent], .cv-popover [data-cv-page]')]
      .find(el => from === 'agent' ? el.dataset.cvAgent === panel.agent : el.dataset.cvPage === from);
    backTo?.focus();
  }

  private async editCollabSettings(el: HTMLInputElement | HTMLButtonElement | HTMLSelectElement): Promise<void> {
    const panel = this.collabPanel;
    const key = el.dataset.cvEdit;
    if (!panel || panel.saving || !key || !this.online || this.busy) return;
    const project = panel.scope === 'new' ? panel.key : this.current?.workItem.projectId;
    if (!project) return;
    const policy = this.v3Policy(panel.scope);
    if (key === 'defaults') {
      panel.alsoDefault = (el as HTMLInputElement).checked;
      if (panel.alsoDefault) this.saveCollabDefault(project, policy);
      this.refreshPanel(panel); return;
    }
    if (el.type === 'number' && !el.checkValidity()) { el.reportValidity(); return; }
    const patch = panel.edit(policy, key, el.value, this.collaborationPresets);
    if (!patch) { this.refreshPanel(panel); return; }
    if (panel.scope === 'new') {
      const next = newPolicy(policy, patch);
      this.newCollabPolicies.set(project, next);
      if (panel.alsoDefault) this.saveCollabDefault(project, next);
      this.refreshPanel(panel); return;
    }
    if (panel.key !== this.current?.stage.id) return;
    panel.error = '';
    panel.saving = true;
    const update = (collaboration: SessionCollaborationState) => {
      const item = this.current;
      if (item?.stage.id !== panel.key || (item.session.collaboration?.policy.revision ?? 0) > (collaboration.policy.revision ?? 0)) return;
      this.replaceSessionItem({ ...item, session: { ...item.session, collaboration } });
    };
    try {
      const { collaboration } = await this.client.patchStageCollaboration(panel.key, { ...patch, version: 3, revision: policy.revision ?? 0 });
      if (panel.alsoDefault) this.saveCollabDefault(project, collaboration.policy);
      update(collaboration);
    } catch (err) {
      panel.error = (err as Error).message;
      try { update((await this.client.stageDelegations(panel.key)).collaboration); } catch { /* 保留错误，不能把未保存的输入当成已授权 */ }
    } finally { panel.saving = false; this.refreshPanel(panel); }
  }

  private handleCollabNavigation(target: HTMLButtonElement): boolean {
    const data = target.dataset;
    if (data.cvOpen) {
      const scope = target.closest('[data-collab-control="new"]') ? 'new' : 'session';
      this.openCollabSettings(scope,data.cvOpen as 'root' | 'review' | 'all'); return true;
    }
    if (data.cvEdit) { void this.editCollabSettings(target); return true; }
    const panel = this.collabPanel;
    if (panel && (data.cvPage || data.cvAgent)) {
      if (data.cvPage === 'all') this.openCollabSettings(panel.scope,'all');
      else if (data.cvPage === 'reload') { void this.loadCollabRoutes(panel); void this.refresh(); }
      else if (data.cvPage === 'close' || data.cvPage === 'back') { this.leaveCollabPage(panel, data.cvPage === 'close'); return true; }
      else if (data.cvAgent) panel.openAgent(data.cvAgent);
      else panel.page = data.cvPage as CollaborationPanel['page'];
      this.refreshPanel(panel);
      if (data.cvPage !== 'reload') this.root.querySelector<HTMLElement>('[data-cv-settings] button:not([disabled]), [data-cv-settings] select:not([disabled])')?.focus({ preventScroll: true });
      return true;
    }
    const active = activeWorkbenchTab(this.workbench);
    if (data.cvTab && active?.kind === 'delegation') {
      const page = data.cvTab as WorkbenchDelegationTab['page'];
      this.updateDelegationTab(active.delegationId, tab => ({ ...tab, page }));
      this.root.querySelector<HTMLElement>(`[data-cv-tab="${page}"]`)?.focus({ preventScroll: true });
      return true;
    }
    if (data.cvTools || target.hasAttribute('data-cv-intervene')) {
      const id = data.cvTools || data.dlgOpen!;
      this.collabIntervention = data.cvTools && this.collabIntervention?.id === id ? undefined : { id };
      if (data.dlgOpen) void this.openDelegationTab(id, target);
      if (this.collabIntervention) void this.loadCollabRoutes(this.panelFor('session'));
      this.renderWorkbench(); return true;
    }
    if (data.cvCommand) { void this.runCollabCommand(target); return true; }
    return false;
  }

  private async runCollabCommand(target: HTMLButtonElement): Promise<void> {
    const id = target.dataset.dlgId!;
    const action = target.dataset.cvCommand as TaskCommand['action'];
    const [revision, runNo, attemptNo] = target.dataset.cvVersion!.split(':').map(Number);
    const panel = target.closest('.cv-tools');
    const reasonInput = panel?.querySelector<HTMLInputElement>('[data-cv-reason]');
    const reason = reasonInput?.value.trim();
    if (action === 'waive' && !reason) { reasonInput?.reportValidity(); return; }
    const routeId = panel?.querySelector<HTMLSelectElement>('[data-cv-replace]')?.value;
    if (action === 'reassign' && !routeId) return;
    const command = { action, revision, runNo, attemptNo, ...(action === 'reassign' ? { routeId } : {}), ...(reason ? { reason } : {}) };
    const key = JSON.stringify([id,command]);
    if (this.collabRequest?.key !== key) this.collabRequest = { key, requestId: globalThis.crypto.randomUUID() };
    const requestId = this.collabRequest.requestId;
    await this.action(async () => {
      const res = await this.client.controlDelegation(id,{ requestId, ...command });
      this.collabRequest = undefined;
      this.collabIntervention = undefined;
      if (res.collaboration && this.current?.workItem.id === res.delegation.parentWorkItemId) {
        this.replaceSessionItem({ ...this.current, session: { ...this.current.session, collaboration: res.collaboration } });
      }
    });
  }

  private syncNewCollabControl(): void {
    const wrap = this.root.querySelector<HTMLElement>('[data-new-collab-wrap]');
    const nudge = this.root.querySelector<HTMLElement>('[data-new-collab-nudge]');
    const agents = this.newAgents();
    const disabled = !this.online || this.busy || !this.data?.available || !agents.length;
    if (wrap && this.supportsCollaborationV3()) {
      this.renderV3Panel(wrap, this.panelFor('new'));
      if (nudge) nudge.hidden = true;
      return;
    }
    const popoverOpen = this.collabPopoverScope === 'new';
    const focusedReviewerSlot = popoverOpen ? this.collabFocusedReviewerSlot : null;
    const policy: SessionCollaborationPolicyInput = {
      enabled: this.newCollabEnabled,
      strategy: this.newCollabStrategy,
      ...(this.newCollabEnabled && this.newCollabStrategy !== 'auto'
        ? {
            strategyScope: this.newCollabStrategyScope,
            ...(this.newCollabStrategyScope === 'turn' && this.newCollabReturnAfterTurn
              ? { returnAfterTurn: this.newCollabReturnAfterTurn }
              : {}),
          }
        : {}),
      ...(this.newCollabReviewers?.length ? { reviewers: this.newCollabReviewers } : {}),
      ...(this.newCollabAllowedAgentIds?.length ? { allowedAgentIds: this.newCollabAllowedAgentIds } : {}),
      maxDelegationsPerChain: this.newCollabMaxPerChain,
    };
    if (wrap) {
      const legacyCollabMode = this.isLegacyCollabCore();
      const catalogSig = this.collabAgentsCatalogSig(agents);
      const presetsSig = this.collaborationPresets.map(p => `${p.id}:${p.name}`).join('|');
      const key = JSON.stringify([policy, this.newAgent, popoverOpen, focusedReviewerSlot, disabled, legacyCollabMode, catalogSig, presetsSig]);
      if (wrap.dataset.collabControlKey !== key) {
        wrap.dataset.collabControlKey = key;
        const patched = this.patchCollabControlInPlace(wrap, {
          scope: 'new',
          policy,
          agents,
          parentAgentId: this.newAgent,
          popoverOpen,
          focusedReviewerSlot,
          envReady: true,
          disabled,
          activeCount: 0,
          legacyCollabMode,
          presetsCount: this.collaborationPresets.length,
        });
        if (!patched) {
          wrap.innerHTML = collaborationComposerControlHtml({
            scope: 'new',
            policy,
            agents,
            parentAgentId: this.newAgent,
            popoverOpen,
            focusedReviewerSlot,
            envReady: true,
            disabled,
            legacyCollabMode,
            presets: this.collaborationPresets,
          });
        }
      }
      if (popoverOpen) this.positionCollabPopover('new');
    }
    if (nudge) {
      const hasCollabSkill = /\/collab-(?:verify|dual-review)\b/i.test(this.newGoal);
      const showNudge = hasCollabSkill && !this.newCollabEnabled;
      nudge.hidden = !showNudge;
      if (showNudge) {
        nudge.innerHTML = `<div class="collab-skill-nudge" data-collab-skill-nudge="new" role="status"><span>检测到协作技能模板，但当前未开启自主协作。</span><button type="button" class="btn-line" data-collab-nudge-enable="new"${disabled ? ' disabled' : ''}>一键开启 ⇄ 协作</button></div>`;
      } else if (nudge.innerHTML) {
        nudge.innerHTML = '';
      }
    }
  }

  private syncNewWorkspaceState(): void {
    const project = this.newProject();
    if (!project) return;
    if (this.hydratedWorkspaceProjectId !== project.id) {
      this.hydratedWorkspaceProjectId = project.id;
      this.newWorkspaceMode = resolveDefaultWorkspaceMode(project, CockpitApp.loadRememberedWorkspaceMode(project.id));
      this.newWorkspaceBaseRef = '';
    }
    if (project.isGitRepo === false && this.newWorkspaceMode !== 'local') {
      this.newWorkspaceMode = 'local';
      this.newWorkspaceBaseRef = '';
    }
    if (this.newWorkspaceBaseRef && project.branches?.length && !project.branches.includes(this.newWorkspaceBaseRef)) {
      this.newWorkspaceBaseRef = '';
    }
  }

  private selectNewWorkspaceMode(mode: WorkspaceMode): void {
    const project = this.newProject();
    if (mode === 'worktree' && project?.isGitRepo === false) return;
    this.newWorkspaceMode = mode;
    if (mode === 'local') this.newWorkspaceBaseRef = '';
    if (project) CockpitApp.rememberWorkspaceMode(project.id, mode);
    this.syncNewWorkspaceControls();
  }

  private syncNewWorkspaceControls(): void {
    const project = this.newProject();
    const isGitRepo = project?.isGitRepo !== false;
    const disabled = !this.online || this.busy || !this.data?.available || !this.data.agents.length;
    const worktreeDisabled = disabled || !isGitRepo;

    const intro = this.root.querySelector<HTMLElement>('[data-new-workspace-intro]');
    if (intro) {
      intro.textContent = this.newWorkspaceMode === 'worktree'
        ? '独立 Worktree（分离 HEAD）运行，按轮读结果再验收'
        : isGitRepo
          ? '本地目录运行，按轮读结果再验收'
          : '本地非 Git 目录运行，按轮读结果再验收';
    }

    const wrap = this.root.querySelector<HTMLElement>('[data-new-workspace-wrap]');
    if (wrap) {
      const branches = project?.branches ?? [];
      const headLabel = project?.currentBranch
        ? `当前 HEAD (${project.currentBranch})`
        : project?.headSha
          ? `当前 HEAD (${project.headSha.slice(0, 7)})`
          : '当前 HEAD';
      const key = JSON.stringify([this.newWorkspaceMode, this.newWorkspaceBaseRef, isGitRepo, headLabel, branches, disabled]);
      if (wrap.dataset.wsKey !== key) {
        wrap.dataset.wsKey = key;
        const refOptions = [`<option value="">${esc(headLabel)}</option>`, ...branches.map(b => `<option value="${esc(b)}"${this.newWorkspaceBaseRef === b ? ' selected' : ''}>${esc(b)}</option>`)].join('');
        const refSelectHtml = this.newWorkspaceMode === 'worktree' && isGitRepo
          ? `<select class="cockpit-ws-ref" name="workspaceBaseRef" data-new-base-ref aria-label="Worktree 基准分支" title="选择 Worktree 起始基准分支（默认主仓库当前 HEAD）"${disabled ? ' disabled' : ''}>${refOptions}</select>`
          : '';
        const worktreeTip = isGitRepo ? '在独立隔离的 Git Worktree（分离 HEAD）中运行' : '非 Git 目录仅支持本地模式';
        wrap.innerHTML = `<input type="hidden" name="workspaceMode" value="${this.newWorkspaceMode}"><div class="cockpit-ws-seg" role="group" aria-label="工作区模式"><button type="button" class="cockpit-ws-btn${this.newWorkspaceMode === 'local' ? ' is-active' : ''}" data-new-workspace-mode="local" aria-pressed="${this.newWorkspaceMode === 'local'}" title="直接在项目本地目录运行"${disabled ? ' disabled' : ''}>本地</button><button type="button" class="cockpit-ws-btn${this.newWorkspaceMode === 'worktree' ? ' is-active' : ''}" data-new-workspace-mode="worktree" aria-pressed="${this.newWorkspaceMode === 'worktree'}" data-ws-disabled="${!isGitRepo ? 'true' : 'false'}" title="${esc(worktreeTip)}"${worktreeDisabled ? ' disabled' : ''}>Worktree</button></div>${refSelectHtml}`;
      }
    }

    const notice = this.root.querySelector<HTMLElement>('[data-local-concurrency-notice]');
    if (notice) {
      const activeLocalCount = project?.activeLocalCount ?? countActiveLocalSessions(this.data?.items ?? [], project?.id);
      const showNotice = this.newWorkspaceMode === 'local' && activeLocalCount > 0 && isGitRepo;
      notice.hidden = !showNotice;
      if (showNotice) {
        const noticeKey = JSON.stringify([activeLocalCount, disabled]);
        if (notice.dataset.noticeKey !== noticeKey) {
          notice.dataset.noticeKey = noticeKey;
          notice.innerHTML = `<span>该项目有 <b>${activeLocalCount}</b> 个运行中的本地会话，为避免文件改动冲突建议改用 Worktree</span><button type="button" class="btn-line cockpit-ws-switch-btn" data-switch-new-worktree${disabled ? ' disabled' : ''}>改用 Worktree</button>`;
        }
      } else {
        notice.innerHTML = '';
        delete notice.dataset.noticeKey;
      }
    }
  }

  private stashCurrentSessionLogDom(): void {
    const prevRefs = this.getSessionRefs();
    if (!prevRefs || !this.logKey || !prevRefs.log.childNodes.length) return;
    const prevItem = this.data?.items.find(c => c.workItem.id === prevRefs.workItemId);
    if (!prevItem) return;
    const frag = prevRefs.log.ownerDocument.createDocumentFragment();
    while (prevRefs.log.firstChild) frag.appendChild(prevRefs.log.firstChild);
    this.sessionLogDomCache.delete(prevRefs.workItemId);
    this.sessionLogDomCache.set(prevRefs.workItemId, {
      attempt: prevItem.stage.attempts,
      logKey: this.logKey,
      diffLinksDisabled: prevRefs.log.dataset.diffLinksDisabled ?? '',
      fragment: frag,
    });
    while (this.sessionLogDomCache.size > 6) {
      const oldest = this.sessionLogDomCache.keys().next().value;
      if (oldest === undefined) break;
      this.sessionLogDomCache.delete(oldest);
    }
  }

  private renderNew(): void {
    this.stashCurrentSessionLogDom();
    this.sessionRefs = undefined;
    const content = (this.getShellRefs()?.content ?? this.root.querySelector<HTMLElement>('[data-cockpit-content]'))!;
    delete content.dataset.session;
    // 一个项目都没有：主区只给「选择本地文件夹」，没有可发送的输入框
    if (this.data?.available && !cockpitProjects(this.data).length) {
      const canAdd = this.online && !this.busy && !this.addingProjects;
      const emptyKey = JSON.stringify([canAdd]);
      if (!content.querySelector('[data-new-no-projects]') || content.dataset.emptyKey !== emptyKey) {
        content.dataset.emptyKey = emptyKey;
        content.innerHTML = `<div class="cockpit-new cockpit-new-empty" data-new-no-projects><div class="cockpit-new-inner"><div class="cockpit-new-head"><h1>添加一个本地项目开始</h1></div><button type="button" class="btn-ink" data-add-project${canAdd ? '' : ' disabled'}>选择本地文件夹</button><p class="cockpit-local-note">选中的文件夹会出现在左侧 Projects，是 Git 仓库时自动识别分支与远端。</p></div></div>`;
      }
      this.formKey = '';
      return;
    }
    delete content.dataset.emptyKey;
    this.syncNewWorkspaceState();
    const agents = this.newAgents();
    if (agents.length && !agents.some(agent => agent.id === this.newAgent)) {
      this.newAgent = agents[0].id;
      this.newPermissionMode = coercePermissionMode(agents[0].permissionMode ?? defaultPermissionModeForEngine(agents[0].engine));
      this.newModel = 'default';
      this.newEffort = 'default';
      this.newServiceTier = 'default';
      this.newCustomModelOpen = false;
      this.newCustomModelDraft = '';
      this.serviceTierPopover = null;
    }
    const selectedAgent = agents.find(agent => agent.id === this.newAgent);
    // 项目由 data-new-project-wrap 单独同步，换项目不重建输入框
    const key = JSON.stringify([this.data?.available, this.data?.agents]);
    const controlsDisabled = !this.online || this.busy || !this.data?.available || !agents.length;
    const existingForm = content.querySelector('[data-session-new]');
    const focusedInsideForm = Boolean(document.activeElement?.closest?.('[data-session-new]'));
    if (!existingForm || content.querySelector('[data-new-no-projects]') || (this.formKey !== key && !focusedInsideForm)) {
      this.formKey = key;
      content.innerHTML = `<div class="cockpit-new"><div class="cockpit-new-stage"><div class="cockpit-new-head"><h1>开始新会话</h1><p class="cockpit-new-intro"><span data-new-project-wrap></span><span data-new-workspace-intro>本地目录运行，按轮读结果再验收</span></p></div></div><div class="cockpit-new-compose-wrap"><div class="cockpit-new-inner">
        <div data-new-worktree-notice></div>
        ${this.data?.available === false ? `<p class="session-interrupted">${esc(this.data.reason)}</p><p class="setup-note">本机配置示例：<code>config/task-center.local.example.json</code></p>` : ''}
        <div class="cockpit-local-concurrency-banner" data-local-concurrency-notice role="status" hidden></div>
        <p class="session-interrupted" data-new-agent-empty role="status" hidden></p>
        <div class="collab-nudge-slot" data-new-collab-nudge hidden></div>
        <form data-session-new><div class="cockpit-composer"><div class="composer-attachments-slot" data-composer-attachments="new"></div><div class="composer-editor-wrap"><div id="cockpit-new-goal-editor" class="composer-editor" data-composer-editor="new" data-placeholder="描述要做的改动、排查的问题，或输入 / 调用技能与命令…" data-empty="true" data-maxlength="10000" role="textbox" aria-multiline="true" aria-label="目标" contenteditable="true"></div><textarea id="cockpit-new-goal" class="composer-value-mirror" name="goal" rows="4" maxlength="10000" tabindex="-1" aria-hidden="true">${esc(this.newGoal)}</textarea></div><div class="cockpit-composer-bar"><div class="cockpit-composer-controls"><span class="cockpit-picker-anchor composer-add-anchor" data-composer-add-wrap="new"></span><input type="file" multiple hidden data-attach-input aria-hidden="true" tabindex="-1"><span class="cockpit-me-control" data-new-agent-wrap></span><span class="cockpit-ws-slot" data-new-workspace-wrap></span><span class="cockpit-collab-new-wrap" data-new-collab-wrap></span><span class="cockpit-goal-new-wrap" data-new-goal-wrap hidden></span></div><div class="cockpit-composer-submit"><span class="cockpit-me-control" data-new-permission-wrap></span><span class="cockpit-me-control" data-new-model-wrap>${this.renderNewModelEffortControl(selectedAgent, controlsDisabled)}</span><span class="cockpit-me-control" data-new-service-tier-wrap></span><button class="composer-round-btn" type="submit" data-mode="send" aria-label="开始会话" title="开始会话（⌘↩）">${ROUND_BUTTON_ICONS.send}</button></div></div></div><p class="session-feedback" data-cockpit-feedback role="alert" hidden></p></form>
        <div class="cockpit-engine-strip" data-new-engine-strip hidden></div></div></div></div>`;
      const newEditor = content.querySelector<HTMLElement>('[data-composer-editor="new"]');
      if (newEditor) {
        setComposerValue(newEditor, this.newGoal, this.slashCtrl.skillsForScope('new'), { forceAll: true });
        resetComposerUndo(newEditor, this.newGoal);
      }
    } else if (this.formKey !== key) {
      this.formKey = key;
      this.syncNewModelControl();
    } else {
      this.syncNewModelControl();
    }
    const newNoticeEl = content.querySelector<HTMLElement>('[data-new-worktree-notice]');
    if (newNoticeEl) {
      const globalNoticeText = this.worktreeNotice?.global ? this.worktreeNotice.text : '';
      if (newNoticeEl.dataset.noticeText !== globalNoticeText) {
        newNoticeEl.dataset.noticeText = globalNoticeText;
        newNoticeEl.innerHTML = globalNoticeText
          ? `<div class="session-worktree-notice" data-worktree-notice role="status"><span>${esc(globalNoticeText)}</span><button type="button" class="session-notice-dismiss" data-worktree-notice-dismiss aria-label="关闭提示">${FLOW_ICONS.close}</button></div>`
          : '';
      }
    }
    this.syncNewProjectControl();
    const agentEmpty = content.querySelector<HTMLElement>('[data-new-agent-empty]');
    if (agentEmpty) {
      const project = this.newProject();
      const noGlobalAgents = Boolean(this.data?.available && !this.data.agents.length);
      const empty = Boolean(this.data?.available && this.data.agents.length && project && !agents.length);
      const missing = project?.pathExists === false;
      agentEmpty.hidden = !noGlobalAgents && !empty && !missing;
      if (missing) {
        agentEmpty.textContent = `「${project!.name}」的目录不存在，可能已被移动或删除。重新定位文件夹后再开会话。`;
      } else if (noGlobalAgents) {
        agentEmpty.innerHTML = `<span>尚未接入任何本机 CLI 引擎（支持 Claude / Codex / Antigravity / DSH / OMP / CodeBuddy 等 30+ 主流 Agent）。</span> <button type="button" class="btn-line" data-open-engines-view>扫描 / 添加本机 CLI</button>`;
      } else if (empty) {
        agentEmpty.textContent = `没有能用于「${project!.name}」的 Agent。在工厂的设置里给 Agent 加上这个项目，重启核心后生效。`;
      } else {
        agentEmpty.textContent = '';
      }
    }
    this.syncNewAgentControl();
    this.syncNewWorkspaceControls();
    this.syncNewGoalControl();
    this.syncNewCollabControl();
    this.syncNewPermissionControl();
    this.syncNewServiceTierControl();
    this.syncNewEngineStrip();
    for (const button of content.querySelectorAll<HTMLButtonElement>('[data-session-new] button')) {
      if (button.dataset.effortIsDefault === 'true' || button.dataset.wsDisabled === 'true' || button.dataset.composerAddDisabled === 'true') {
        button.disabled = true;
      } else {
        button.disabled = controlsDisabled;
      }
    }
    // 目录已不在磁盘上：核心会拒绝新建，提交按钮先停用
    const submitButton = content.querySelector<HTMLButtonElement>('[data-session-new] button[type="submit"]');
    if (submitButton && this.newProject()?.pathExists === false) submitButton.disabled = true;
    const newComposerDisabled = !this.online || this.busy || !this.data?.available;
    for (const input of content.querySelectorAll<HTMLTextAreaElement | HTMLSelectElement | HTMLInputElement>('[data-session-new] textarea, [data-session-new] select, [data-session-new] input:not([type="hidden"])')) {
      input.disabled = input.hasAttribute('data-attach-input')
        ? controlsDisabled
        : newComposerDisabled || input.dataset.collabSole === 'true';
    }
    const newEditor = content.querySelector<HTMLElement>('[data-composer-editor="new"]');
    if (newEditor) syncComposerDisabled(newEditor, newComposerDisabled);
    this.renderComposerAttachments('new');
    this.slashCtrl.prefetch('new');
    this.slashCtrl.syncComposerTokens('new');
  }

  private renderSession(item: CockpitItem): void {
    const content = (this.getShellRefs()?.content ?? this.root.querySelector<HTMLElement>('[data-cockpit-content]'))!;
    let refs = this.getSessionRefs(item.workItem.id);
    if (!refs || refs.content !== content) {
      const reusableRefs = this.getSessionRefs();
      if (reusableRefs && reusableRefs.content === content && reusableRefs.workItemId !== item.workItem.id) {
        // 复用已挂载的会话外壳 DOM，并将上一会话的日志 DOM 离屏缓存在 LRU，切会话免去整壳重解析
        this.stashCurrentSessionLogDom();
        this.destroyEditorHost();
        this.destroyDiffHost();
        content.dataset.session = item.workItem.id;
        reusableRefs.workItemId = item.workItem.id;
        if (reusableRefs.attachmentsSlot) {
          reusableRefs.attachmentsSlot.dataset.composerAttachments = item.workItem.id;
          reusableRefs.attachmentsSlot.innerHTML = '';
        }
        delete reusableRefs.head.dataset.headerKey;
        delete reusableRefs.composeControls.dataset.controlsKey;
        delete reusableRefs.approvals.dataset.renderKey;
        delete reusableRefs.threshold.dataset.thresholdKey;
        delete reusableRefs.switchSlot.dataset.switchKey;
        delete reusableRefs.switchStrip.dataset.stripKey;
        if (reusableRefs.handoffPaletteHost) {
          delete reusableRefs.handoffPaletteHost.dataset.paletteKey;
          delete reusableRefs.handoffPaletteHost.dataset.paletteAgent;
          reusableRefs.handoffPaletteHost.hidden = true;
          reusableRefs.handoffPaletteHost.innerHTML = '';
        }
        delete reusableRefs.contextSlot.dataset.contextKey;
        delete reusableRefs.composerAddWrap.dataset.addKey;
        if (reusableRefs.collabBar) { delete reusableRefs.collabBar.dataset.collabBarKey; delete reusableRefs.collabBar.dataset.collabNudge; }
        if (reusableRefs.goalBar) delete reusableRefs.goalBar.dataset.goalBarKey;
        if (reusableRefs.collabSlot) delete reusableRefs.collabSlot.dataset.collabKey;
        if (reusableRefs.sessionGoalChip) delete reusableRefs.sessionGoalChip.dataset.goalControlKey;
        if (reusableRefs.wbTabs) delete reusableRefs.wbTabs.dataset.tabsKey;
        const cachedDom = this.sessionLogDomCache.get(item.workItem.id);
        if (cachedDom && cachedDom.attempt === item.stage.attempts) {
          this.sessionLogDomCache.delete(item.workItem.id);
          reusableRefs.log.replaceChildren(cachedDom.fragment);
          reusableRefs.log.dataset.diffLinksDisabled = cachedDom.diffLinksDisabled;
          this.logKey = cachedDom.logKey;
        } else {
          this.sessionLogDomCache.delete(item.workItem.id);
          reusableRefs.log.textContent = '';
          delete reusableRefs.log.dataset.diffLinksDisabled;
          this.logKey = '';
        }
        // 进入会话一律停在最新一轮，并跟随之后的输出
        this.scrollKeeper(reusableRefs.log).stickToBottom();
        this.syncScrollBottomButton(reusableRefs.log);
        const draft = this.drafts.get(item.workItem.id) ?? '';
        const replyEditor = reusableRefs.replyEditor;
        if (replyEditor) {
          setComposerValue(replyEditor, draft, this.slashCtrl.skillsForScope('session'), { forceAll: true });
          resetComposerUndo(replyEditor, draft);
        }
        this.sessionTokenSyncKey = '';
        refs = reusableRefs;
      } else if (content.dataset.session !== item.workItem.id || !content.querySelector('[data-session-log]')) {
        this.destroyEditorHost();
        this.destroyDiffHost();
        content.dataset.session = item.workItem.id;
        content.innerHTML = `<div class="session-workspace" data-session-workspace><div class="session-chat-pane" data-session-chat-pane><header class="session-head" data-session-head></header><div class="session-banners" data-session-banners hidden></div><div class="session-log-shell"><div class="session-log" data-session-log tabindex="0" aria-label="按轮会话"></div><button type="button" class="session-scroll-bottom" data-session-scroll-bottom aria-label="回到底部" title="回到底部" hidden>${FLOW_ICONS.arrowDown}</button></div><div class="session-compose-wrap"><div data-session-threshold></div><div data-session-approvals></div><div class="collab-dock-slot" data-session-collab-bar hidden></div><div class="goal-dock-slot" data-session-goal-bar hidden></div><form data-session-compose><div class="cockpit-composer cockpit-composer-reply"><div class="handoff-palette-host" data-handoff-palette-host hidden></div><div class="composer-switch-strip" data-session-switch-strip hidden></div><div class="composer-attachments-slot" data-composer-attachments="${esc(item.workItem.id)}"></div><div class="composer-editor-wrap"><div id="session-input-editor" class="composer-editor" data-composer-editor="session" data-placeholder="" data-empty="true" data-maxlength="8000" role="textbox" aria-multiline="true" aria-label="给 Agent 的消息" contenteditable="true"></div><textarea id="session-input" class="composer-value-mirror" name="input" rows="2" maxlength="8000" tabindex="-1" aria-hidden="true"></textarea></div><div class="cockpit-composer-bar session-compose-actions"><div class="cockpit-composer-controls"><span class="cockpit-picker-anchor composer-add-anchor" data-composer-add-wrap="session"></span><input type="file" multiple hidden data-attach-input aria-hidden="true" tabindex="-1"><div class="session-switch-slot" data-session-switch></div><div class="session-collab-slot" data-session-collab></div><span class="cockpit-goal-session-wrap" data-session-goal-chip hidden></span></div><div class="session-actions cockpit-composer-submit"><span class="cockpit-speed-readout n" data-session-speed hidden></span><div data-session-context></div><span class="cockpit-me-control cockpit-session-compose-controls" data-session-compose-controls></span><button class="composer-round-btn" type="submit" data-session-primary data-mode="idle" aria-label="发送">${ROUND_BUTTON_ICONS.idle}</button></div></div></div><div class="session-compose-foot"><span class="setup-note" data-input-note></span><span class="session-compose-hints" data-session-compose-hints hidden></span></div><p class="session-feedback" data-cockpit-feedback role="alert" hidden></p></form></div></div><div class="session-split-handle" data-workbench-resize role="separator" aria-orientation="vertical" aria-label="调整对话与工作台宽度" tabindex="0" title="拖动调整宽度，双击恢复默认宽度" hidden></div><section class="session-workbench-pane" data-session-workbench aria-label="文件与改动工作台" hidden><div class="wb-header" data-wb-header><div class="wb-tabs-bar" data-wb-tabs role="tablist" aria-label="已打开的文件与改动"></div><div class="wb-header-actions"><button type="button" class="wb-icon-btn" data-wb-toggle-tree aria-label="切换文件树" title="切换文件树" aria-pressed="false">${WB_ICONS.tree}</button><button type="button" class="wb-icon-btn" data-wb-maximize aria-label="展开工作台" title="展开工作台" aria-pressed="false">${WB_ICONS.expand}</button><button type="button" class="wb-icon-btn" data-wb-close aria-label="关闭工作台" title="关闭工作台（Esc）">${WB_ICONS.close}</button></div></div><div class="wb-body" data-wb-body><div class="wb-main" data-wb-main><aside class="wb-view session-diff" data-session-diff hidden role="tabpanel" tabindex="-1" aria-label="只读改动视图"></aside><aside class="wb-view session-diff session-file" data-session-file hidden role="tabpanel" tabindex="-1" aria-label="查看文件"></aside><aside class="wb-view wb-delegation" data-session-delegation hidden role="tabpanel" tabindex="-1" aria-label="子会话透视"></aside></div><aside class="wb-tree-pane" data-wb-tree-pane aria-label="工作区文件树" hidden></aside></div></section></div>`;
        refs = this.captureSessionRefs(content, item.workItem.id);
        this.sessionRefs = refs;
        const cachedDom = this.sessionLogDomCache.get(item.workItem.id);
        if (refs && cachedDom && cachedDom.attempt === item.stage.attempts) {
          this.sessionLogDomCache.delete(item.workItem.id);
          refs.log.replaceChildren(cachedDom.fragment);
          refs.log.dataset.diffLinksDisabled = cachedDom.diffLinksDisabled;
          this.logKey = cachedDom.logKey;
        } else {
          this.sessionLogDomCache.delete(item.workItem.id);
          this.logKey = '';
        }
        if (refs) {
          // 进入会话一律停在最新一轮，并跟随之后的输出
          this.scrollKeeper(refs.log).stickToBottom();
          this.syncScrollBottomButton(refs.log);
        }
        const draft = this.drafts.get(item.workItem.id) ?? '';
        const replyEditor = (refs?.replyEditor ?? content.querySelector<HTMLElement>('[data-composer-editor="session"]'))!;
        setComposerValue(replyEditor, draft, this.slashCtrl.skillsForScope('session'), { forceAll: true });
        resetComposerUndo(replyEditor, draft);
        this.sessionTokenSyncKey = '';
      } else {
        refs = this.captureSessionRefs(content, item.workItem.id);
        this.sessionRefs = refs;
      }
    }
    const { session } = item;
    const head = (refs?.head ?? content.querySelector<HTMLElement>('[data-session-head]'))!;
    const bannersEl = refs?.banners ?? content.querySelector<HTMLElement>('[data-session-banners]');
    if (this.headerCustomModel.workItemId !== item.workItem.id) {
      this.headerCustomModel = { workItemId: item.workItem.id, open: false, draft: '' };
    }
    const agent = this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
    const engine = agent?.engine ?? 'claude-code';
    const resumeCommand = engine === 'agy' ? `agy --conversation ${session.sessionId ?? ''}` : engine === 'codex' ? `codex resume ${session.sessionId ?? ''}` : `claude --resume ${session.sessionId ?? ''}`;
    const resume = this.renderRecovery(item, resumeCommand);
    const currentPermissionMode = coercePermissionMode(session.permissionMode);
    const archived = Boolean(item.workItem.archivedAt);
    const hasSessionId = Boolean(session.sessionId);
    const escapeDisabled = this.online && !this.busy && hasSessionId ? '' : ' disabled';
    const escapeTitle = hasSessionId ? '' : ' title="会话尚未建立 session id，暂时无法在别处打开"';
    const escapeMenuItems = archived || session.state === 'elsewhere' || session.state === 'accepted'
      || (session.state === 'interrupted' && !hasSessionId) ? '' : session.state === 'running' ? (this.escapeOptions
      ? `<button type="button" class="cockpit-menu-row session-more-item" role="menuitem" data-session-escape-mode="wait"${escapeDisabled}${escapeTitle}>${HEAD_ICONS.external}<span>等这一轮结束后交出</span></button><button type="button" class="cockpit-menu-row session-more-item" role="menuitem" data-session-escape-mode="interrupt"${escapeDisabled}${escapeTitle}>${HEAD_ICONS.external}<span>打断并交出</span></button>`
      : `<button type="button" class="cockpit-menu-row session-more-item" role="menuitem" data-session-escape${escapeDisabled}${escapeTitle}>${HEAD_ICONS.external}<span>在别处打开</span></button>`)
      : `<button type="button" class="cockpit-menu-row session-more-item" role="menuitem" data-session-escape-mode="now"${escapeDisabled}${escapeTitle}>${HEAD_ICONS.external}<span>在别处打开</span></button>`;
    const origin = item.workItem.sessionSource;
    const originExists = Boolean(origin && this.data?.items.some(candidate => candidate.workItem.id === origin.workItemId));
    const originHtml = origin
      ? originExists
        ? `<div class="session-origin"><button class="btn-ghost" type="button" data-session-source="${esc(origin.workItemId)}">来自 #${esc(callsign(origin.workItemId))} 的结论与改动</button><span class="setup-note">第 ${origin.round} 轮快照</span></div>`
        : `<div class="session-origin"><span class="session-origin-missing">来自 #${esc(callsign(origin.workItemId))}（来源会话已删除）</span><span class="setup-note">第 ${origin.round} 轮快照</span></div>`
      : '';
    const wsMode = effectiveSessionWorkspaceMode(item);
    const isGitRepo = session.workspace?.isGitRepo !== false;
    const unloaded = isWorktreeUnloaded(item);
    const pinned = isWorktreePinned(item);
    const changeStatus = session.workspace?.changeStatus;
    const changeBadge = wsMode === 'worktree' && isGitRepo ? formatWorktreeChangeStatus(changeStatus) : undefined;
    const noticeText = this.worktreeNotice && (this.worktreeNotice.workItemId === item.workItem.id || this.worktreeNotice.global)
      ? this.worktreeNotice.text
      : '';
    const hookError = session.workspace?.hookError ?? '';
    const displayBranch = session.branch ?? session.workspace?.branch;
    const activeWbTab = activeWorkbenchTab(this.workbench);
    const wbDiffOpen = Boolean(this.workbench.open && activeWbTab?.kind === 'diff');
    const wbFileOpen = Boolean(this.workbench.open && activeWbTab?.kind === 'file');
    const wbCollabOpen = Boolean(this.workbench.open && activeWbTab?.kind === 'collab_timeline');
    const engineStatus = this.data?.engines?.find(candidate => candidate.engine === engine);
    const engineAccountsPreview = engineStatus?.accountsPreview ?? [];
    const activeSessionAccountId = item.workItem.accountId ?? session.account?.id ?? engineStatus?.activeAccountId;
    const projectPolicy = cockpitProjects(this.data).find(p => p.id === item.workItem.projectId)?.accountPolicies?.[engine as CockpitEngineId];
    const collabHeaderSig = session.collaboration
      ? [
        session.collaboration.policy.enabled,
        session.collaboration.policy.strategy ?? 'auto',
        session.collaboration.envReady ?? true,
        session.collaboration.pendingRestartNotice ?? '',
        session.collaboration.activeChainUsed,
        session.collaboration.activeChainLimit,
        session.collaboration.blockedReason ?? '',
        session.collaboration.pendingApprovals?.length ?? 0,
        session.collaboration.delegations.map(d => [d.id, d.task?.revision, d.deliveredToParent, d.parentRoundNumber, d.status, d.title, d.targetAgentId, d.targetEngine, d.continuedFromRun, d.deliveredToParent, d.readonlyBreachFiles?.join(',') ?? '', d.startedAt ?? '', d.finishedAt ?? '', contentSignature(d.conclusion)]),
      ]
      : null;
    const nativeSubHeaderSig = session.nativeSubagents?.length
      ? session.nativeSubagents.map(s => [s.id, s.status, s.role, s.liveActivity ?? '', s.toolCallCount ?? 0, s.completedAt ?? ''])
      : null;
    const headerKey = JSON.stringify([this.supportsCollaborationV3(), item.workItem.title, archived, origin, originExists, session.state, session.rounds.length, session.pendingInputs.length, session.approvals.some(a => a.status === 'pending'), wsMode, isGitRepo, unloaded, pinned, changeStatus, session.workspace?.appliedAt, session.workspace?.hasArchivedSnapshot, session.workspace?.archiveDirty, session.workspace?.archiveUnmergedCommits, noticeText, hookError, displayBranch, session.worktree, hasSessionId, session.canAccept, session.resume, session.restart, session.handoff, session.hibernated, session.fault, session.retireAfterTurn, session.account, session.rotationNotice, engineAccountsPreview, activeSessionAccountId, projectPolicy, item.workItem.accountPinned, session.changes, resume, this.online, this.busy, this.escapeOptions, this.sessionMoreMenuOpen, this.sessionOverviewOpen, wbDiffOpen, wbFileOpen, wbCollabOpen, collabHeaderSig, nativeSubHeaderSig, item.stage.status, item.stage.attempts, sessionLabel(item)]);
    if (head.dataset.headerKey !== headerKey) {
      head.dataset.headerKey = headerKey;
      const wsBadge = wsMode === 'local'
        ? '<span class="session-ws-badge is-local">本地</span>'
        : '<span class="session-ws-badge is-worktree">Worktree</span>';
      const unloadedBadge = unloaded ? '<span class="session-ws-state is-unloaded">已释放磁盘</span>' : '';
      const changeBadgeHtml = changeBadge
        ? `<span class="session-ws-change is-${changeBadge.tone}" data-worktree-change-status="${changeBadge.tone}" title="${esc(changeBadge.title)}">${esc(changeBadge.label)}</span>`
        : '';
      const pinMenuItem = wsMode === 'worktree'
        ? `<button type="button" class="cockpit-menu-row session-more-item${pinned ? ' is-pinned' : ''}" role="menuitem" data-session-pin-toggle aria-pressed="${pinned ? 'true' : 'false'}" title="${pinned ? '已锁定，豁免后台上限自动清理；点击取消锁定' : '锁定（不自动清理），豁免后台数量上限淘汰'}"${this.online && !this.busy ? '' : ' disabled'}>${pinned ? RAIL_ICONS.lock : RAIL_ICONS.unlock}<span>${pinned ? '已锁定（取消）' : '锁定 Worktree'}</span></button>`
        : '';
      const refHtml = !isGitRepo
        ? `<code title="${esc(session.worktree ?? '')}">非 Git 目录</code>`
        : displayBranch
          ? `<code title="${esc(session.worktree ?? '')}">${esc(displayBranch)}</code>`
          : session.worktree
            ? `<code title="${esc(session.worktree)}">分离 HEAD</code>`
            : `<span>${wsMode === 'local' ? '正在启动本地会话…' : '正在创建 worktree…'}</span>`;
      const diffDisabled = !this.online || this.busy || !isGitRepo;
      const diffLabel = session.changes
        ? `改动 (+${session.changes.additions} −${session.changes.deletions})`
        : '查看改动';
      const diffTitleText = isGitRepo ? diffLabel : '当前项目目录不是 Git 仓库，无改动视图';
      const showWorktreeSettlement = wsMode === 'worktree' && isGitRepo && item.stage.attempts > 0;
      const showLocalToWorktree = wsMode === 'local' && isGitRepo && item.stage.attempts > 0;
      const localToWtReady = showLocalToWorktree && session.rounds.length > 0 && session.state !== 'running' && session.state !== 'elsewhere'
        && !session.pendingInputs.length && !session.approvals.some(a => a.status === 'pending');
      const localToWtTitle = !session.rounds.length
        ? ' title="完成首轮对话后可转出到独立 Worktree"'
        : session.state === 'running'
          ? ' title="请等待当前轮次结束后再转出到独立 Worktree"'
          : session.state === 'elsewhere'
            ? ' title="会话在别处继续中，请先接回来再转出"'
            : ' title="保留当前对话上下文，在同项目下开出独立 Worktree 会话继续修改"';
      const localToWorktreeAction = showLocalToWorktree
        ? `<button class="cockpit-menu-row session-more-item" type="button" role="menuitem" data-session-local-to-worktree${localToWtTitle}${!this.online || this.busy || !localToWtReady ? ' disabled' : ''}>${HEAD_ICONS.branch}<span>转到独立 Worktree…</span></button>`
        : '';
      const applyDisabled = !this.online || this.busy || session.state === 'running' || changeStatus?.kind === 'clean';
      const applyTitle = changeStatus?.kind === 'clean'
        ? ' title="当前没有可应用回主仓库的改动"'
        : session.state === 'running'
          ? ' title="等待当前轮次结束后可应用回主仓库"'
          : ' title="安全预检并将改动以未提交补丁应用回主仓库工作区"';
      const branchDisabled = !this.online || this.busy || session.state === 'running';
      const settlementMenuItems = showWorktreeSettlement
        ? `<button class="cockpit-menu-row session-more-item" type="button" role="menuitem" data-session-worktree-apply${applyTitle}${applyDisabled ? ' disabled' : ''}>${HEAD_ICONS.apply}<span>应用回本地</span></button><button class="cockpit-menu-row session-more-item" type="button" role="menuitem" data-session-worktree-branch${branchDisabled ? ' disabled' : ''}>${HEAD_ICONS.branch}<span>创建分支</span></button>`
        : localToWorktreeAction;
      const unloadedActions = `<span class="session-unloaded-actions">${session.workspace?.hasArchivedSnapshot ? `<button class="btn-ghost session-discard-snapshot-btn" type="button" data-session-discard-snapshot${this.online && !this.busy ? '' : ' disabled'}>丢弃快照</button>` : ''}<button class="btn-line" type="button" data-session-rehydrate${this.online && !this.busy ? '' : ' disabled'}>恢复工作区</button></span>`;
      const unloadedBanner = unloaded
        ? `<div class="session-unloaded-banner" data-worktree-unloaded-banner role="status"><span>${session.workspace?.hasArchivedSnapshot ? '工作区目录已释放（改动已安全保存在快照中，仍可应用、建分支、查看改动或随时恢复）' : '工作区目录已释放（当前无未合入改动，随时可恢复工作区）'}</span>${unloadedActions}</div>`
        : '';
      const noticeHtml = noticeText
        ? `<div class="session-worktree-notice" data-worktree-notice role="status"><span>${esc(noticeText)}</span><button type="button" class="session-notice-dismiss" data-worktree-notice-dismiss aria-label="关闭提示">${FLOW_ICONS.close}</button></div>`
        : '';
      const hookErrorHtml = hookError
        ? `<div class="session-hook-error" data-worktree-hook-error role="alert"><strong>Worktree 钩子执行失败</strong><span>${esc(hookError)}</span></div>`
        : '';
      const filesButton = item.stage.attempts > 0 && (session.worktree || unloaded)
        ? `<button class="session-head-icon-btn${wbFileOpen ? ' is-active' : ''}" type="button" data-wb-open-root aria-label="打开文件工作台" title="文件"${this.online && !this.busy ? '' : ' disabled'}>${HEAD_ICONS.files}</button>`
        : '';
      const acceptButton = session.canAccept
        ? `<button class="session-head-icon-btn is-accept" type="button" data-session-accept aria-label="验收通过" title="验收通过"${this.online && !this.busy ? '' : ' disabled'}>${HEAD_ICONS.accept}</button>`
        : '';
      const parkMenuItem = !archived && item.stage.status === 'claimed' && session.state !== 'elsewhere' && session.state !== 'accepted'
        ? `<button type="button" class="cockpit-menu-row session-more-item" role="menuitem" data-session-park title="${session.state === 'running' ? '本轮结束后自动休眠释放本机 CLI 进程' : '休眠释放本机 CLI 进程，发消息自动恢复'}"${this.online && !this.busy ? '' : ' disabled'}>${HEAD_ICONS.sleep}<span>${session.state === 'running' ? '本轮后休眠释放' : '休眠释放进程'}</span></button>`
        : '';
      let accountBadgeHtml = '';
      if (engineAccountsPreview.length >= 2 && !archived && session.state !== 'accepted') {
        const opts = engineAccountsPreview.map(acc => {
          const tag = !acc.enabled ? ' · 停用'
            : acc.status === 'cooling' ? ' · 冷却'
              : acc.status === 'auth_expired' ? (acc.kind === 'oauth' ? ' · 需重登' : ' · 需恢复')
                : acc.status === 'unauthenticated' ? ' · 未登录'
                  : acc.kind === 'relay' ? ' · 中转'
                    : '';
          const selected = acc.id === activeSessionAccountId ? ' selected' : '';
          const forbidden = !acc.enabled || acc.status !== 'ready' || (projectPolicy?.blockRelays && (acc.kind === 'relay' || acc.routeKind === 'relay'))
            || (projectPolicy && projectPolicy.mode !== 'inherit' && !projectPolicy.allowedAccountIds.includes(acc.id));
          return `<option value="${esc(acc.id)}"${selected}${forbidden ? ' disabled' : ''}>${esc(acc.label + tag)}</option>`;
        }).join('');
        accountBadgeHtml = `<select class="session-account-select" data-session-account-select="${esc(item.stage.id)}" aria-label="当前会话账号" title="在当前对话内原地切换账号（不新开会话）"${this.online && !this.busy ? '' : ' disabled'}>${opts}</select><label class="cockpit-policy-check"><input type="checkbox" data-session-account-pin="${esc(item.stage.id)}"${item.workItem.accountPinned ? ' checked' : ''}${this.online && !this.busy ? '' : ' disabled'}>锁定账号</label>`;
      } else if (session.account?.label || engineStatus?.accountLabel) {
        accountBadgeHtml = `<span class="session-account-pill" data-session-account-pill title="当前会话账号">${esc(session.account?.label ?? engineStatus?.accountLabel ?? '')}</span>`;
      }
      const notice = session.rotationNotice;
      const canConfirm = notice?.hadSideEffects && notice.targetAccountId && ['needs_attention', 'failed'].includes(item.stage.status) && !archived;
      const rotationBannerHtml = notice ? `<div class="session-rotation-banner${notice.hadSideEffects ? ' is-warn' : ''}" data-session-rotation-banner role="status"><span>${esc(notice.reason)}${notice.toAccount ? ` → ${esc(notice.toAccount)}` : ''}</span>${canConfirm ? `<button type="button" class="btn-line" data-session-rotation-confirm="${esc(item.stage.id)}" data-attempt="${item.stage.attempts}"${this.online && !this.busy ? '' : ' disabled'}>核对后继续</button>` : ''}</div>` : '';
      const menuActionsHtml = [settlementMenuItems, pinMenuItem, parkMenuItem, escapeMenuItems].filter(Boolean).join('');
      const moreOpen = this.sessionMoreMenuOpen;
      const moreMenuHtml = `<span class="session-more-anchor"><button type="button" class="session-head-icon-btn${moreOpen ? ' is-open' : ''}" data-session-more-toggle aria-label="更多操作与会话信息" aria-haspopup="menu" aria-expanded="${moreOpen ? 'true' : 'false'}" title="更多">${HEAD_ICONS.more}</button><div class="session-more-menu" data-session-more-menu role="menu" aria-label="会话操作与状态"${moreOpen ? '' : ' hidden'}><div class="session-more-info session-meta"><div class="session-more-info-row"><span class="session-more-id n">#${callsign(item.workItem.id)}</span><span class="session-status">${esc(sessionLabel(item))}</span></div><div class="session-more-badges">${this.sessionProjectBadge(item)}${wsBadge}${unloadedBadge}${changeBadgeHtml}</div><div class="session-more-ref">${refHtml}</div></div>${menuActionsHtml ? `<div class="session-more-sep"></div><div class="session-more-actions">${menuActionsHtml}</div>` : ''}</div></span>`;
      const overviewAnchorHtml = sessionOverviewAnchorHtml({
        open: this.sessionOverviewOpen,
        collab: session.collaboration,
        nativeSubagents: session.nativeSubagents,
        agents: this.data?.agents ?? [],
        isChildSession: Boolean(item.workItem.parentWorkItemId),
        isGitRepo,
        workspaceMode: wsMode,
        branchLabel: displayBranch,
        changes: session.changes,
        diffDisabled,
        diffLabel,
        diffTitle: diffTitleText,
        wbDiffOpen,
        wbCollabOpen,
        busy: !this.online || this.busy,
      });
      const settings = this.supportsCollaborationV3() && !item.workItem.parentWorkItemId && !archived && session.state !== 'accepted'
        ? `<button type="button" class="session-head-icon-btn" data-cv-open="all" aria-label="协作设置" title="协作设置">${ICONS.collab}</button>` : '';
      head.innerHTML = `<div class="session-title-row"><h1 class="session-head-title" title="${esc(item.workItem.title)}">${esc(item.workItem.title)}</h1><span class="session-head-actions">${overviewAnchorHtml}${settings}${accountBadgeHtml}${acceptButton}${moreMenuHtml}${filesButton}</span></div>`;
      if (bannersEl) {
        const bannersHtml = `${originHtml}${rotationBannerHtml}${noticeHtml}${hookErrorHtml}${unloadedBanner}${resume}`;
        bannersEl.innerHTML = bannersHtml;
        bannersEl.hidden = !bannersHtml;
      }
      if (this.sessionOverviewOpen || this.sessionMoreMenuOpen) {
        this.fitSessionHeaderPopovers();
      }
    }
    const controlsEl = (refs?.composeControls ?? content.querySelector<HTMLElement>('[data-session-compose-controls]'))!;
    const composeControlsKey = this.sessionComposeControlsKey(item, agent, engine);
    const editingComposeModel = this.headerCustomModel.open && this.headerCustomModel.workItemId === item.workItem.id
      && controlsEl.contains(document.activeElement) && Boolean(document.activeElement?.closest?.('[data-session-model-custom]'));
    const draggingSessionEffort = this.effortDrag?.scope === 'session';
    if (controlsEl.dataset.controlsKey !== composeControlsKey && !editingComposeModel && !draggingSessionEffort) {
      const canEditControls = this.canEditSessionControls(item);
      const existingAnchor = controlsEl.querySelector<HTMLElement>('[data-me-anchor="session"]');
      const sessionMeParams = this.modelEffortPopover === 'session'
        ? this.buildSessionModelEffortParams(item, agent, engine)
        : null;
      const permissionBtn = controlsEl.querySelector<HTMLButtonElement>('[data-permission-toggle="session"]');
      const permissionUnchanged = Boolean(permissionBtn)
        && permissionBtn!.dataset.permissionValue === currentPermissionMode
        && permissionBtn!.disabled === !canEditControls
        && this.permissionPopover !== 'session';
      if (existingAnchor && sessionMeParams && permissionUnchanged && this.serviceTierPopover !== 'session' && this.patchModelEffortAnchor(existingAnchor, sessionMeParams)) {
        const speedWrap = controlsEl.querySelector<HTMLElement>('[data-session-service-tier-wrap]');
        const nextSpeedHtml = this.renderSessionServiceTierControl(item, agent, engine);
        if (speedWrap) speedWrap.innerHTML = nextSpeedHtml;
        else if (nextSpeedHtml) controlsEl.insertAdjacentHTML('beforeend', `<span class="cockpit-me-control" data-session-service-tier-wrap>${nextSpeedHtml}</span>`);
        controlsEl.dataset.controlsKey = composeControlsKey;
        this.positionModelEffortPopover('session');
      } else {
        const prevModelScroll = controlsEl.querySelector<HTMLElement>('[data-model-list="session"]')?.scrollTop ?? 0;
        controlsEl.dataset.controlsKey = composeControlsKey;
        const modePill = this.renderPermissionControlHtml('session', engine, currentPermissionMode, !canEditControls);
        const modelEffortPill = this.renderSessionModelEffortControl(item, agent, engine);
        const speedPill = this.renderSessionServiceTierControl(item, agent, engine);
        controlsEl.innerHTML = `${modePill}${modelEffortPill}<span class="cockpit-me-control" data-session-service-tier-wrap>${speedPill}</span>`;
        const nextModelList = controlsEl.querySelector<HTMLElement>('[data-model-list="session"]');
        if (nextModelList && prevModelScroll > 0) nextModelList.scrollTop = prevModelScroll;
        if (this.modelEffortPopover === 'session') this.positionModelEffortPopover('session');
        if (this.permissionPopover === 'session') this.positionPermissionPopover('session');
        if (this.serviceTierPopover === 'session') this.positionServiceTierPopover('session');
      }
    }
    const hintsEl = (refs?.hints ?? content.querySelector<HTMLElement>('[data-session-compose-hints]'))!;
    const log = (refs?.log ?? content.querySelector<HTMLElement>('[data-session-log]'))!;
    const roundKey = `${item.workItem.id}:${item.stage.attempts}`;
    const visibleCount = this.visibleRoundCounts.get(roundKey) ?? SESSION_ROUNDS_PER_PAGE;
    const visibleRounds = visibleSessionRounds(session.rounds, visibleCount);
    const systemEvents = session.systemEvents ?? [];
    const dismissedForItem = this.dismissedEventsFor(item.workItem.id);
    const expandedUserMsgsForItem = this.expandedUserMsgs.get(item.workItem.id);
    const expandedDiffCardsForItem = this.expandedDiffCards.get(item.workItem.id);
    const showAllDiffCardsForItem = this.showAllDiffCards.get(item.workItem.id);
    const expandedGoalContRoundsForItem = this.expandedGoalContRounds.get(item.workItem.id);
    const pendingInputs = this.mergedPendingInputs(item);
    const hasOlder = session.history ? (visibleRounds[0]?.number ?? 1) > 1 : visibleRounds.length < session.rounds.length;
    const historyLoading = this.historyLoading.has(roundKey);
    const baseLogKey = sessionLogKey(visibleRounds, pendingInputs, this.expandedOutputs, systemEvents, {
      dismissedSystemEvents: dismissedForItem,
      expandedUserMsgs: expandedUserMsgsForItem,
      expandedDiffCards: expandedDiffCardsForItem,
      showAllDiffCards: showAllDiffCardsForItem,
      expandedGoalContRounds: expandedGoalContRoundsForItem,
    });
    const latestRoundNum = visibleRounds.at(-1)?.number ?? 0;
    const latestMissedDismissed = latestRoundNum > 0
      && this.dismissedMissedReviewRounds.has(`${item.workItem.id}:${item.stage.attempts}:${latestRoundNum}`);
    const collabLogKey = session.collaboration
      ? JSON.stringify([
        Boolean(!this.online || this.busy),
        session.collaboration.policy.enabled,
        session.collaboration.policy.strategy ?? 'auto',
        session.collaboration.policy.strategyActivatedAt ?? '',
        session.collaboration.policy.reviewers ?? [],
        session.collaboration.envReady ?? null,
        latestMissedDismissed,
        item.stage.agentId ?? item.workItem.requestedAgents?.develop ?? '',
        activeWbTab?.kind === 'delegation' ? activeWbTab.delegationId : '',
        session.collaboration.delegations.map(d => [d.id, d.task?.revision, d.deliveredToParent, d.parentAttempt, d.parentRoundNumber, d.chainId, d.chainSeq, d.status, d.title, d.mode, d.targetAgentId, d.execution, d.faultKind, d.targetModel ?? '', d.targetEffort ?? '', d.continuedFromRun, d.changedFilesCount, d.readonlyBreachFiles?.join(',') ?? '', contentSignature(d.livePreview), contentSignature(d.conclusion), contentSignature(d.error), d.startedAt ?? '', d.finishedAt ?? '']),
      ])
      : '';
    const faultLogKey = JSON.stringify([
      this.online && !this.busy && !archived && session.state !== 'accepted' && session.state !== 'elsewhere',
      session.fault ?? null,
      this.findAlternateReadyAccount(item, engine, session.fault?.accountId)?.id ?? '',
    ]);
    const key = `${baseLogKey}\0${hasOlder ? 1 : 0}\0${historyLoading ? 1 : 0}\0${engine}\0${session.state === 'running' ? 1 : 0}\0${collabLogKey}\0${faultLogKey}`;
    let diffCardChanged = false;
    if (key !== this.logKey) {
      diffCardChanged = this.patchSessionLog(log, item, engine, visibleRounds, pendingInputs, systemEvents, {
        hasOlder,
        historyLoading,
        dismissedSystemEvents: dismissedForItem,
        expandedUserMsgs: expandedUserMsgsForItem ?? new Set(),
        expandedDiffCards: expandedDiffCardsForItem ?? new Set(),
        showAllDiffCards: showAllDiffCardsForItem ?? new Set(),
        expandedGoalContRounds: expandedGoalContRoundsForItem ?? new Set(),
      });
      this.logKey = key;
    }
    this.updateRunningStatusUi(item, content, refs);
    const input = (refs?.input ?? content.querySelector<HTMLTextAreaElement>('[name="input"]'))!;
    const replyEditor = refs ? refs.replyEditor : content.querySelector<HTMLElement>('[data-composer-editor="session"]');
    const canWakeReply = this.canSessionWakeReply(item);
    const replyDisabled = !this.online || (!canWakeReply && item.stage.status !== 'claimed') || session.state === 'elsewhere' || this.busy;
    input.disabled = replyDisabled;
    if (replyEditor) syncComposerDisabled(replyEditor, replyDisabled);
    const primaryBtn = (refs?.primaryBtn ?? content.querySelector<HTMLButtonElement>('[data-session-primary]'))!;
    primaryBtn.dataset.replyDisabled = String(replyDisabled);
    this.renderComposerAttachments(item.workItem.id);
    this.slashCtrl.prefetch('session');
    if (!this.composerComposing) {
      const skillNamesKey = this.slashCtrl.skillsForScope('session').map(skill => skill.name).join('\0');
      const editorVal = replyEditor ? readComposerValue(replyEditor) : '';
      const tokenSyncKey = `${item.workItem.id}\0${skillNamesKey}\0${editorVal}`;
      if (tokenSyncKey !== this.sessionTokenSyncKey) {
        this.sessionTokenSyncKey = tokenSyncKey;
        this.slashCtrl.syncComposerTokens('session');
      }
    }
    const placeholder = this.sessionReplyPlaceholder(item, engine, canWakeReply);
    input.placeholder = placeholder;
    if (replyEditor) replyEditor.dataset.placeholder = placeholder;
    // 等你回答：回复输入框用强调色描边提示（取代原来结论上的红色竖边）
    (replyEditor?.closest<HTMLElement>('.cockpit-composer') ?? content.querySelector<HTMLElement>('.cockpit-composer-reply'))
      ?.classList.toggle('is-awaiting', this.sessionAwaitsReply(item, replyDisabled));
    const questionKey = `${item.workItem.id}:${session.history?.totalRounds ?? session.rounds.at(-1)?.number ?? 0}:${session.state}`;
    const sessionAddWrap = refs?.composerAddWrap ?? content.querySelector<HTMLElement>('[data-composer-add-wrap="session"]');
    const addMenuActive = this.composerAddPopover === 'session'
      || Boolean(sessionAddWrap && document.activeElement && sessionAddWrap.contains(document.activeElement));
    if (!replyDisabled && !addMenuActive && ['question', 'waiting'].includes(session.state) && this.focusedQuestion !== questionKey) {
      if (replyEditor) {
        replyEditor.focus();
        const len = readComposerValue(replyEditor).length;
        setComposerSelection(replyEditor, len, len);
      } else {
        input.focus();
      }
      this.focusedQuestion = questionKey;
    }
    const inputNoteEl = (refs?.inputNote ?? content.querySelector<HTMLElement>('[data-input-note]'))!;
    const inputNoteText = item.stage.status === 'claimed' ? '' : session.state === 'accepted' ? '会话已结束'
      : item.workItem.archivedAt ? (unloaded ? '会话已归档并释放工作区目录，续接时自动恢复' : '会话已归档，对话记录已保留')
      : unloaded ? (canWakeReply ? '工作区目录已释放，发消息或点上方「恢复工作区」将自动重建' : '工作区目录已释放，点上方「恢复工作区」或「接着这次会话」自动重建')
      : session.hibernated ? (session.resume?.available ? '' : (session.resume?.reason ?? session.hibernated.message ?? '休眠会话暂时无法自动唤醒'))
      : session.fault?.recoverable ? ''
      : session.state === 'interrupted' ? item.stage.attentionReason ?? item.stage.error ?? '会话已中断，原 worktree 保留'
      : item.stage.status === 'ready' && item.stage.resumeRequest && item.stage.retryAgentId && item.stage.retryAgentId !== item.stage.agentId ? `正在交给 ${this.agentName(item.stage.retryAgentId)}…`
      : item.stage.status === 'ready' && item.stage.resumeRequest ? '正在唤醒会话…'
      : item.stage.status === 'ready' && item.stage.attempts > 0 ? '正在重新启动会话…'
      : '等待核心准备会话';
    if (inputNoteEl.textContent !== inputNoteText) inputNoteEl.textContent = inputNoteText;
    inputNoteEl.hidden = !inputNoteText;
    const composeFoot = refs ? refs.composeFoot : content.querySelector<HTMLElement>('.session-compose-foot');
    if (composeFoot) composeFoot.hidden = !inputNoteText && hintsEl.hidden;
    const approvals = (refs?.approvals ?? content.querySelector<HTMLElement>('[data-session-approvals]'))!;
    const pendingApprovals = session.approvals.filter(approval => approval.status === 'pending');
    const childPendingApprovals = (session.collaboration?.pendingApprovals ?? []).filter(a => {
      const d = session.collaboration?.delegations.find(d => d.id === a.delegationId);
      return !d?.task || (d.startApprovalStatus !== 'pending' && !(activeWbTab?.kind === 'delegation' && activeWbTab.delegationId === d.id && activeWbTab.item));
    });
    const approvalKey = JSON.stringify([engine, currentPermissionMode, item.stage.status, pendingApprovals, childPendingApprovals, this.online, this.busy]);
    if (approvals.dataset.renderKey !== approvalKey) {
      const drafts = new Map([...approvals.querySelectorAll<HTMLElement>('[data-approval-card]')].map(card => [card.dataset.approvalCard!, card.querySelector<HTMLTextAreaElement>('textarea')?.value ?? '']));
      const questionDrafts = readAllQuestionDrafts(approvals);
      const focused = document.activeElement as HTMLTextAreaElement | null;
      const focusedId = focused?.matches('[data-approval-message]') ? focused.closest<HTMLElement>('[data-approval-card]')?.dataset.approvalCard : undefined;
      const selection = focusedId ? [focused?.selectionStart ?? 0, focused?.selectionEnd ?? 0] : undefined;
      const disabledAttr = this.online && !this.busy ? '' : ' disabled';
      const canEscalate = item.stage.status === 'claimed';
      const parentApprovalsHtml = pendingApprovals.map(approval => approval.questions?.length ? questionCardHtml(approval, engineLabel(engine), questionDrafts.get(approval.id) ?? new Map(),
        { disabledAttr, submitAttrs: `data-approval="${esc(approval.id)}" data-decision="allow"`, skipAttrs: `data-approval="${esc(approval.id)}" data-decision="deny"` }) : `<section class="watch-approval" data-approval-card="${esc(approval.id)}"><p class="watch-approval-title">${engineLabel(engine)} 想用 ${esc(approval.tool)}</p><code>${esc(approval.detail)}</code>${approval.scope === 'turn' ? '<p class="setup-note">权限有效至当前轮次结束。</p>' : ''}<label class="sr" for="approval-message-${esc(approval.id)}">拒绝说明</label><textarea id="approval-message-${esc(approval.id)}" data-approval-message rows="2" maxlength="2000" placeholder="拒绝时说明原因">${esc(drafts.get(approval.id) ?? '')}</textarea>${engine !== 'claude-code' ? '<p class="setup-note">说明将记入介入记录；如需 Agent 看到，请再发一条消息。</p>' : ''}<div class="plate-actions"><button class="btn-grease" data-approval="${esc(approval.id)}" data-decision="allow"${disabledAttr}>${approval.scope === 'turn' ? '允许本轮权限' : '允许这一次'}</button>${canEscalate && currentPermissionMode === 'default' ? `<button class="btn-line" data-approval="${esc(approval.id)}" data-decision="allow" data-escalate-mode="auto"${disabledAttr}>允许并自动判断</button>` : ''}${canEscalate && (currentPermissionMode === 'default' || currentPermissionMode === 'auto') ? `<button class="btn-line" data-approval="${esc(approval.id)}" data-decision="allow" data-escalate-mode="bypassPermissions"${disabledAttr}>允许并全量放开</button>` : ''}<button class="btn-line" data-approval="${esc(approval.id)}" data-decision="deny"${disabledAttr}>拒绝并说明</button></div></section>`).join('');
      const childApprovalsHtml = delegationApprovalCardsHtml(childPendingApprovals, this.data?.agents ?? [], {
        busy: !this.online || this.busy,
        questionDrafts,
        rejectionDrafts: drafts,
      });
      approvals.innerHTML = `${parentApprovalsHtml}${childApprovalsHtml}`;
      approvals.dataset.renderKey = approvalKey;
      if (focusedId && selection) {
        const restored = [...approvals.querySelectorAll<HTMLElement>('[data-approval-card]')].find(card => card.dataset.approvalCard === focusedId)?.querySelector<HTMLTextAreaElement>('textarea');
        restored?.focus({ preventScroll: true }); restored?.setSelectionRange(selection[0], selection[1]);
      }
    }
    this.renderContextThreshold(item, (refs?.threshold ?? content.querySelector<HTMLElement>('[data-session-threshold]'))!);
    const collabBarSlot = refs?.collabBar ?? content.querySelector<HTMLElement>('[data-session-collab-bar]');
    if (collabBarSlot) {
      this.renderCollaborationBar(item, collabBarSlot);
    }
    const goalBarSlot = refs?.goalBar ?? content.querySelector<HTMLElement>('[data-session-goal-bar]');
    const composeWrapEl = refs?.composeWrap ?? content.querySelector<HTMLElement>('.session-compose-wrap');
    if (goalBarSlot && composeWrapEl) {
      this.renderGoalBar(item, engine, currentPermissionMode, goalBarSlot, composeWrapEl);
    }
    this.renderContextMeter(item, (refs?.contextSlot ?? content.querySelector<HTMLElement>('[data-session-context]'))!);
    this.renderSwitch(
      item,
      (refs?.switchSlot ?? content.querySelector<HTMLElement>('[data-session-switch]'))!,
      (refs?.switchStrip ?? content.querySelector<HTMLElement>('[data-session-switch-strip]'))!,
      refs?.handoffPaletteHost ?? content.querySelector<HTMLElement>('[data-handoff-palette-host]'),
    );
    const collabSlot = refs?.collabSlot ?? content.querySelector<HTMLElement>('[data-session-collab]');
    if (collabSlot) this.renderSessionCollabControl(item, collabSlot);
    this.syncSessionComposerAddAndGoal(item, { replyDisabled, canWakeReply, engine });
    this.syncPrimaryButton();
    const diffLinksDisabled = !this.online || this.busy;
    const diffDisabledFlag = diffLinksDisabled ? '1' : '0';
    if (diffCardChanged || log.dataset.diffLinksDisabled !== diffDisabledFlag) {
      log.dataset.diffLinksDisabled = diffDisabledFlag;
      for (const child of log.children) {
        const el = child as HTMLElement;
        if (el.dataset.round === undefined) continue;
        const diffCard = findDirectChild(el, c => c.classList.contains('session-diff-card'));
        if (!diffCard) continue;
        for (const link of diffCard.querySelectorAll<HTMLButtonElement>('[data-session-diff-round]')) {
          if (link.disabled !== diffLinksDisabled) link.disabled = diffLinksDisabled;
        }
      }
    }
    this.renderWorkbench();
    this.maybeHotReloadOpenFiles(item);
    this.syncRunningClockTimer();
  }

  /**
   * 增量更新运行中用时、速率、静默提示与输入框底部提示条：
   * 供 renderSession 与 1s 客户端计时器共用，不重画会话日志或输入框。
   */
  private updateRunningStatusUi(item: CockpitItem, content: HTMLElement, sessionRefs?: CockpitSessionRefs): void {
    const { session } = item;
    const archived = Boolean(item.workItem.archivedAt);
    const refs = sessionRefs ?? this.getSessionRefs(item.workItem.id);
    const log = refs ? refs.log : content.querySelector<HTMLElement>('[data-session-log]');
    const silenceMs = runningSilenceMs(session);
    const showSilenceHint = silenceMs !== undefined && silenceMs >= RUNNING_SILENCE_HINT_MS;
    const hintsEl = refs ? refs.hints : content.querySelector<HTMLElement>('[data-session-compose-hints]');
    if (hintsEl) {
      const modelHint = formatSessionModelHint(session.model);
      const sessionAgent = this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
      const sessionEngineLabel = engineLabel(sessionAgent?.engine ?? 'claude-code');
      const hintSpans: string[] = [];
      if (session.retireAfterTurn) {
        const retireMsg = session.retireReason === 'version_changed'
          ? '检测到 Codex 已升级，当前轮结束后将自动回收旧版进程'
          : session.retireReason === 'config_changed'
            ? '检测到 Codex 模型配置已更新，当前轮结束后将自动回收旧进程'
            : (session.retireReason === 'account_changed' || !session.retireReason)
              ? `检测到 ${esc(sessionEngineLabel)} 切换账号，当前轮结束后将自动回收旧账号进程（不新开会话）`
              : '当前轮结束后将自动休眠释放本机进程';
        hintSpans.push(`<span class="setup-note">${retireMsg}</span>`);
      }
      if (session.hibernated && !archived && session.hibernated.reason === 'account_changed') {
        hintSpans.push(`<span class="setup-note">已随 ${esc(sessionEngineLabel)} 切号回收旧账号进程；发消息将按新账号在原对话自动恢复</span>`);
      } else if (session.hibernated && !archived && session.hibernated.reason === 'version_changed') {
        hintSpans.push('<span class="setup-note">已随 Codex 升级回收旧版进程；发消息将以新版自动恢复</span>');
      } else if (session.hibernated && !archived && session.hibernated.reason === 'config_changed') {
        hintSpans.push('<span class="setup-note">已随 Codex 模型配置更新回收旧进程；发消息将以最新模型列表自动恢复</span>');
      } else if (session.state === 'interrupted' && !session.fault?.recoverable && this.canEditSessionControls(item)) {
        if (!session.resume?.available && session.restart?.available) {
          const restartAction = session.restart.kind === 'switch' ? '重试交接' : '重新开始';
          hintSpans.push(`<span class="setup-note">可先切换模型或思考强度，点上方「${restartAction}」即按新配置继续</span>`);
        }
      }
      const activeNativeSubs = (session.nativeSubagents ?? []).filter(sub => sub.status === 'running');
      if (session.state === 'running' && activeNativeSubs.length > 0) {
        const firstSub = activeNativeSubs[0];
        const activitySummary = firstSub.liveActivity ? `：${firstSub.liveActivity}` : '';
        const subText = activeNativeSubs.length > 1
          ? `正在并行运行 ${activeNativeSubs.length} 个子智能体（${firstSub.role}${activitySummary}），点顶栏右上角可查看实时进度`
          : `子智能体「${firstSub.role}」运行中${activitySummary}，点顶栏右上角可查看实时进度`;
        hintSpans.push(`<span class="setup-note session-subagent-note" data-running-subagent-note>${esc(subText)}</span>`);
      } else if (showSilenceHint) {
        hintSpans.push(`<span class="setup-note session-idle-note" data-running-idle-note>已 ${esc(sessionDuration(silenceMs))} 无新输出，可能在等待上游响应或后台任务；如确认已卡住可点右侧停止按钮打断</span>`);
      }
      if (session.model?.pending && modelHint.note) hintSpans.push(`<span class="setup-note">${esc(modelHint.note)}</span>`);
      if (this.effortFallbackNotice) hintSpans.push(`<span class="setup-note">${esc(this.effortFallbackNotice)}</span>`);
      const errorParts = [modelHint.error, session.effort?.error].filter((v): v is string => Boolean(v));
      const hintsHtml = hintSpans.length || errorParts.length
        ? `${hintSpans.join('')}${errorParts.map(text => `<span class="session-model-error" role="status">${esc(text)}</span>`).join('')}`
        : '';
      if (hintsEl.dataset.hintsHtml !== hintsHtml) {
        hintsEl.dataset.hintsHtml = hintsHtml;
        hintsEl.hidden = !hintsHtml;
        hintsEl.innerHTML = hintsHtml;
        const inputNoteEl = refs ? refs.inputNote : content.querySelector<HTMLElement>('[data-input-note]');
        const composeFoot = refs ? refs.composeFoot : content.querySelector<HTMLElement>('.session-compose-foot');
        if (composeFoot && inputNoteEl) composeFoot.hidden = inputNoteEl.hidden && hintsEl.hidden;
      }
    }
    const running = session.state === 'running' ? [...session.rounds].reverse().find(round => round.state === 'running') : undefined;
    if (log) {
      let runningSummary: HTMLElement | undefined;
      for (let i = log.children.length - 1; i >= 0; i--) {
        const child = log.children[i] as HTMLElement;
        if (child.dataset.state === 'running') {
          const proc = findDirectChild(child, el => el.classList.contains('session-process'));
          runningSummary = proc ? findDirectChild(proc, el => el.tagName === 'SUMMARY') : undefined;
          if (runningSummary) break;
        }
      }
      if (runningSummary) {
        const clock = runningSummary.querySelector<HTMLElement>('[data-running-clock]');
        if (clock && running) {
          const startMs = this.resolveRunningRoundStartMs(item, running);
          const nextDuration = sessionDuration(Math.max(0, Date.now() - startMs));
          if (clock.textContent !== nextDuration) clock.textContent = nextDuration;
        }
        const runningSpeedEl = runningSummary.querySelector<HTMLElement>('[data-running-speed]');
        if (runningSpeedEl && running) {
          const liveSpeed = roundTokenSpeed(running);
          if (liveSpeed) {
            const nextText = `· ${liveSpeed.label}`;
            if (runningSpeedEl.hidden) runningSpeedEl.hidden = false;
            if (runningSpeedEl.textContent !== nextText) runningSpeedEl.textContent = nextText;
            if (runningSpeedEl.title !== liveSpeed.tooltip) runningSpeedEl.title = liveSpeed.tooltip;
          } else if (!runningSpeedEl.hidden || runningSpeedEl.textContent) {
            runningSpeedEl.hidden = true;
            runningSpeedEl.textContent = '';
            runningSpeedEl.removeAttribute('title');
          }
        }
        const idleCue = runningSummary.querySelector<HTMLElement>('[data-running-idle]');
        if (idleCue) {
          if (showSilenceHint) {
            const nextIdle = `· 已 ${sessionDuration(silenceMs)} 无新输出`;
            if (idleCue.hidden) idleCue.hidden = false;
            if (idleCue.textContent !== nextIdle) idleCue.textContent = nextIdle;
            if (!idleCue.title) idleCue.title = '等待上游模型或后台命令响应；如确认已卡住，可点右侧停止按钮打断';
          } else if (!idleCue.hidden || idleCue.textContent) {
            idleCue.hidden = true;
            idleCue.textContent = '';
            idleCue.removeAttribute('title');
          }
        }
      }
    }
    const sessionSpeedEl = refs ? refs.sessionSpeed : content.querySelector<HTMLElement>('[data-session-speed]');
    if (sessionSpeedEl) {
      const latestSpeed = latestSessionTokenSpeed(session.rounds);
      if (latestSpeed) {
        if (sessionSpeedEl.hidden) sessionSpeedEl.hidden = false;
        if (sessionSpeedEl.textContent !== latestSpeed.label) sessionSpeedEl.textContent = latestSpeed.label;
        if (sessionSpeedEl.title !== latestSpeed.tooltip) sessionSpeedEl.title = latestSpeed.tooltip;
      } else if (!sessionSpeedEl.hidden || sessionSpeedEl.textContent) {
        sessionSpeedEl.hidden = true;
        sessionSpeedEl.textContent = '';
        sessionSpeedEl.removeAttribute('title');
      }
    }
    if (session.goal) {
      const goalBarEl = refs?.goalBar ?? content.querySelector<HTMLElement>('[data-session-goal-bar]');
      const elapsedEl = goalBarEl?.querySelector<HTMLElement>('[data-goal-elapsed]');
      if (elapsedEl) {
        const nextElapsed = formatGoalElapsed(session.goal);
        if (elapsedEl.textContent !== nextElapsed) elapsedEl.textContent = nextElapsed;
      }
    }
    if (session.collaboration?.delegations.length) {
      const nowMs = Date.now();
      const escAttrSelector = (val: string) =>
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(val)
          : val.replace(/["\\]/g, '\\$&');
      for (const del of session.collaboration.delegations) {
        if (!isActiveDelegationStatus(del.status)) continue;
        const nextText = formatDelegationElapsed(del, nowMs);
        const safeId = escAttrSelector(del.id);
        for (const el of this.root.querySelectorAll<HTMLElement>(`[data-dlg-elapsed="${safeId}"], [data-collab-dock-elapsed="${safeId}"]`)) {
          if (el.textContent !== nextText) el.textContent = nextText;
        }
      }
    }
  }

  private renderCollaborationBar(item: CockpitItem, slot: HTMLElement): void {
    const collab = item.session.collaboration;
    const guard = this.pendingActiveDelegationsGuard?.workItemId === item.workItem.id ? this.pendingActiveDelegationsGuard : undefined;
    const draft = this.drafts.get(item.workItem.id) ?? '';
    const showSkillNudge = !this.supportsCollaborationV3() && /\/collab-(?:verify|dual-review)\b/i.test(draft) && !collab?.policy.enabled && !item.workItem.archivedAt && item.session.state !== 'accepted';
    const busy = !this.online || this.busy;
    const collabKey = collab
      ? [
        collab.policy.enabled,
        collab.policy.strategy ?? 'auto',
        collab.policy.maxDelegationsPerChain,
        collab.activeChainUsed,
        collab.activeChainLimit,
        collab.waitingForDelegations,
        collab.autoResumePaused,
        collab.deliveryGap,
        collab.blockedReason ?? '',
        collab.blockedDetail ?? '',
        collab.pendingRestartNotice ?? '',
        collab.pendingApprovals?.map(a => [a.delegationId, a.approvalId, a.tool, contentSignature(a.detail), a.kind ?? '', a.questions?.length ?? 0]) ?? [],
        collab.delegations.map(d => [d.id, d.task?.revision, d.deliveredToParent, d.status, d.title, d.targetAgentId, d.mode, d.changedFilesCount, d.readonlyBreachFiles?.length ?? 0, contentSignature(d.livePreview), contentSignature(d.error), d.finishedAt ?? '']),
      ]
      : null;
    const key = JSON.stringify([collabKey, guard?.actionLabel ?? '', guard?.activeDelegations.length ?? 0, showSkillNudge, busy]);
    slot.dataset.collabNudge = showSkillNudge ? '1' : '';
    if (slot.dataset.collabBarKey === key) return;
    slot.dataset.collabBarKey = key;
    const dockHtml = collaborationDockBarHtml(collab, this.data?.agents ?? [], { busy });
    const guardHtml = activeDelegationsConfirmHtml(guard, busy);
    const nudgeHtml = showSkillNudge
      ? `<div class="collab-skill-nudge" data-collab-skill-nudge="session" role="status"><span>检测到协作技能模板，但本会话未开启自主协作。</span><button type="button" class="btn-line" data-collab-nudge-enable="session"${busy ? ' disabled' : ''}>一键开启 ⇄ 协作</button></div>`
      : '';
    const gap = collab?.deliveryGap && !collab.delegations.some(d => isActiveDelegationStatus(d.status))
      ? `<div class="cv-gap" role="status">${esc(collab.deliveryGap)} <button type="button" data-collab-timeline-open>查看协作</button></div>` : '';
    const html = `${guardHtml}${nudgeHtml}${gap}${dockHtml}`;
    slot.hidden = !html;
    slot.innerHTML = html;
  }

  private collabAgentsCatalogSig(agents: readonly CockpitAgent[]): string {
    return JSON.stringify(agents.map(a => [
      a.id,
      a.name,
      a.engine,
      a.defaultModel ?? '',
      (a.models ?? []).map(m => [m.value, m.label, m.supportedEfforts ?? []]),
    ]));
  }

  /**
   * 原地增量更新协作触发胶囊与已打开的协作配置气泡（绝不销毁 `.collab-popover` 外壳或同槽位 `<select>`），
   * 根治切换策略/引擎/模型/强度时的白屏闪烁、下拉销毁丢焦点与目录失同步。
   */
  private patchCollabControlInPlace(
    slot: HTMLElement,
    opts: {
      scope: 'new' | 'session';
      policy: SessionCollaborationPolicyInput;
      agents: readonly CockpitAgent[];
      parentAgentId?: string;
      popoverOpen: boolean;
      focusedReviewerSlot: number | null;
      envReady?: boolean;
      pendingRestartNotice?: string;
      disabled: boolean;
      activeCount: number;
      legacyCollabMode?: boolean;
      presetsCount?: number;
    },
  ): boolean {
    const { scope, policy, agents, parentAgentId, popoverOpen, focusedReviewerSlot, envReady, pendingRestartNotice, disabled, activeCount, legacyCollabMode = false, presetsCount = 0 } = opts;
    const toggleBtn = slot.querySelector<HTMLButtonElement>(`[data-collab-open-popover="${scope}"]`);
    const popover = slot.querySelector<HTMLElement>(`[data-collab-popover="${scope}"]`);
    if (!toggleBtn || popoverOpen !== Boolean(popover)) return false;
    if (popover && (presetsCount > 0) !== Boolean(popover.querySelector('[data-collab-presets]'))) return false;

    const toggleMeta = collaborationToggleMeta({ policy, agents, parentAgentId, activeCount, legacyCollabMode });
    const showClearTurn = Boolean(toggleMeta.isTurnScoped && activeCount === 0);
    const controlWrap = slot.querySelector<HTMLElement>(`[data-collab-control="${scope}"]`);
    if (controlWrap) controlWrap.classList.toggle('is-turn-scoped', showClearTurn);
    toggleBtn.classList.toggle('is-active', toggleMeta.active);
    toggleBtn.classList.toggle('is-turn', Boolean(toggleMeta.isTurnScoped));
    toggleBtn.setAttribute('aria-expanded', popoverOpen ? 'true' : 'false');
    toggleBtn.title = toggleMeta.title;
    toggleBtn.disabled = disabled;
    const iconEl = toggleBtn.querySelector<HTMLElement>('[data-collab-toggle-icon]');
    if (iconEl && iconEl.innerHTML !== toggleMeta.iconHtml) iconEl.innerHTML = toggleMeta.iconHtml;
    const labelEl = toggleBtn.querySelector<HTMLElement>('[data-collab-toggle-label]');
    if (labelEl && labelEl.textContent !== toggleMeta.label) labelEl.textContent = toggleMeta.label;
    const clearTurnBtn = slot.querySelector<HTMLButtonElement>(`[data-collab-clear-turn="${scope}"]`);
    if (clearTurnBtn) {
      clearTurnBtn.hidden = !showClearTurn;
      clearTurnBtn.disabled = disabled;
    }

    if (!popover) return true;

    const enabled = Boolean(policy.enabled);
    const strategy = normalizeCollaborationStrategyUi(policy.strategy);
    const maxPerChain = policy.maxDelegationsPerChain ?? 6;
    const allowedSet = policy.allowedAgentIds?.length ? new Set(policy.allowedAgentIds) : undefined;
    const checkedCount = agents.filter(a => !allowedSet || allowedSet.has(a.id)).length;
    const pendingRestart = Boolean(pendingRestartNotice || envReady === false);
    const agentsListSig = collabAgentsListSig(agents);

    const readyTag = popover.querySelector<HTMLElement>('[data-collab-ready-tag]');
    if (readyTag) {
      const nextText = !enabled ? '未开启' : pendingRestart ? '下轮生效' : '本轮已就绪';
      if (readyTag.textContent !== nextText) readyTag.textContent = nextText;
      readyTag.classList.toggle('is-ready', enabled && !pendingRestart);
      readyTag.classList.toggle('is-pending', enabled && pendingRestart);
    }

    const switchInput = popover.querySelector<HTMLInputElement>(`[data-collab-toggle-enabled="${scope}"]`);
    if (switchInput) {
      switchInput.checked = enabled;
      switchInput.disabled = disabled;
    }
    const switchText = popover.querySelector<HTMLElement>('[data-collab-switch-text]');
    if (switchText) switchText.textContent = enabled ? '已开启' : '未开启';

    for (const card of popover.querySelectorAll<HTMLButtonElement>(`[data-collab-strategy][data-collab-scope="${scope}"]`)) {
      const isSelected = enabled && card.dataset.collabStrategy === strategy;
      card.classList.toggle('is-selected', isSelected);
      card.setAttribute('aria-checked', isSelected ? 'true' : 'false');
      card.disabled = disabled;
    }

    const showScopeBar = enabled && (strategy === 'verify' || strategy === 'dual_review');
    const strategyScope = legacyCollabMode ? 'session' : normalizeCollaborationStrategyScopeUi(policy.strategyScope, 'turn');
    const scopeBar = popover.querySelector<HTMLElement>('[data-collab-scope-bar]');
    if (scopeBar) {
      scopeBar.hidden = !showScopeBar;
      for (const btn of scopeBar.querySelectorAll<HTMLButtonElement>(`[data-collab-scope-opt][data-collab-scope="${scope}"]`)) {
        const isSelected = btn.dataset.collabScopeOpt === strategyScope;
        btn.classList.toggle('is-selected', isSelected);
        btn.setAttribute('aria-checked', isSelected ? 'true' : 'false');
        btn.disabled = disabled || legacyCollabMode;
      }
      const noteEl = scopeBar.querySelector<HTMLElement>('[data-collab-scope-note]');
      if (noteEl) {
        const nextNote = collaborationScopeNoteText(policy, legacyCollabMode);
        if (noteEl.textContent !== nextNote) noteEl.textContent = nextNote;
      }
    }

    const reviewersSection = popover.querySelector<HTMLElement>('[data-collab-reviewers-section]');
    const effectiveReviewers = enabled && (strategy === 'verify' || strategy === 'dual_review')
      ? resolveEffectiveReviewers(agents, parentAgentId, strategy, policy.reviewers)
      : [];
    const showReviewers = effectiveReviewers.length > 0;
    const prevShowReviewers = reviewersSection ? !reviewersSection.hidden : false;
    if (reviewersSection) {
      reviewersSection.hidden = !showReviewers;
      if (!showReviewers) {
        if (reviewersSection.innerHTML) reviewersSection.innerHTML = '';
        reviewersSection.dataset.strategyTag = '';
      } else {
        const existingSlots = [...reviewersSection.querySelectorAll<HTMLElement>('[data-collab-reviewer-slot]')];
        const canPatchSlotsInPlace = reviewersSection.dataset.strategyTag === strategy
          && existingSlots.length === effectiveReviewers.length;
        if (canPatchSlotsInPlace) {
          existingSlots.forEach((el, idx) => {
            const spec = effectiveReviewers[idx];
            const selectedAgent = agents.find(a => a.id === spec.agentId) ?? agents[0];
            const currentModel = spec.model ?? '';
            const currentEffort = spec.effort ?? '';
            const effortOpts = reviewerEffortOptions(selectedAgent, currentModel || 'default');
            const slotHeading = strategy === 'dual_review'
              ? `${idx + 1} · ${spec.focus || (idx === 0 ? '边界与回归' : '架构与简洁性')}`
              : '兜底校验模型';

            el.classList.toggle('is-focused', strategy === 'dual_review' && focusedReviewerSlot === idx);
            el.dataset.slotAgent = selectedAgent?.id ?? '';
            el.dataset.slotModel = currentModel || 'default';

            const headingEl = el.querySelector<HTMLElement>('[data-slot-heading]');
            if (headingEl && headingEl.textContent !== slotHeading) headingEl.textContent = slotHeading;

            // 原地同步引擎 <select>：保留节点与焦点，仅在 Agent 目录变化且 options 确实不同时刷新 options
            const agentSel = el.querySelector<HTMLSelectElement>(`[data-collab-reviewer-agent="${scope}"]`);
            if (agentSel) {
              if (agentSel.dataset.agentsSig !== agentsListSig) {
                agentSel.dataset.agentsSig = agentsListSig;
                const sameAgents = agentSel.options.length === agents.length
                  && agents.every((a, i) => {
                    const eng = engineLabel(a.engine);
                    const lbl = eng !== a.name ? `${a.name}（${eng}）` : a.name;
                    return agentSel.options[i]?.value === a.id && agentSel.options[i]?.textContent === lbl;
                  });
                if (!sameAgents) agentSel.innerHTML = reviewerAgentOptionsHtml(agents, selectedAgent?.id);
              }
              if (selectedAgent && agentSel.value !== selectedAgent.id) agentSel.value = selectedAgent.id;
              agentSel.setAttribute('aria-label', `${slotHeading} 引擎`);
              agentSel.disabled = disabled;
            }

            // 原地同步模型 <select>：保留节点与焦点，仅在选中 Agent 或该 Agent 模型目录变化且 options 确实不同时刷新 options
            const modelSel = el.querySelector<HTMLSelectElement>(`[data-collab-reviewer-model="${scope}"]`);
            if (modelSel) {
              const concreteModels = (selectedAgent?.models ?? []).filter(m => m.value !== 'default');
              const hasCustom = Boolean(currentModel && !concreteModels.some(m => m.value === currentModel));
              const modelsSig = JSON.stringify([
                selectedAgent?.id ?? '',
                selectedAgent?.defaultModel ?? '',
                concreteModels.map(m => [m.value, m.label]),
                hasCustom ? currentModel : '',
              ]);
              if (modelSel.dataset.modelsSig !== modelsSig) {
                modelSel.dataset.modelsSig = modelsSig;
                const expectedModelVals = ['default', ...concreteModels.map(m => m.value), ...(hasCustom ? [currentModel] : [])];
                const defaultLabel = selectedAgent?.defaultModel
                  ? `默认（${shortModelLabel(selectedAgent.models ?? [], selectedAgent.defaultModel)}）`
                  : '跟随 Agent 默认';
                const expectedModelLabels = [defaultLabel, ...concreteModels.map(m => m.label || m.value), ...(hasCustom ? [currentModel] : [])];
                const sameModels = modelSel.options.length === expectedModelVals.length
                  && expectedModelVals.every((v, i) => modelSel.options[i]?.value === v && modelSel.options[i]?.textContent === expectedModelLabels[i]);
                if (!sameModels) modelSel.innerHTML = reviewerModelOptionsHtml(selectedAgent, currentModel);
              }
              const targetModelVal = currentModel || 'default';
              if (modelSel.value !== targetModelVal) modelSel.value = targetModelVal;
              modelSel.setAttribute('aria-label', `${slotHeading} 模型`);
              modelSel.disabled = disabled;
            }

            // 原地同步推理强度按钮组：强度列表未变时仅切换选中态，变化时仅替换按钮组
            const effortsEl = el.querySelector<HTMLElement>(`[data-collab-reviewer-efforts="${idx}"]`);
            if (effortsEl) {
              const effortOptsKey = effortOpts.join(',');
              effortsEl.hidden = effortOpts.length === 0;
              if (effortsEl.dataset.effortOpts !== effortOptsKey) {
                effortsEl.dataset.effortOpts = effortOptsKey;
                effortsEl.innerHTML = reviewerEffortButtonsHtml(scope, idx, effortOpts, currentEffort, disabled);
              } else {
                for (const btn of effortsEl.querySelectorAll<HTMLButtonElement>('[data-collab-reviewer-effort]')) {
                  const val = btn.dataset.effortValue ?? '';
                  btn.classList.toggle('is-selected', val === 'default' ? !currentEffort : val === currentEffort);
                  btn.disabled = disabled;
                }
              }
            }
          });
        } else {
          // 策略结构切换（如 auto ↔ verify ↔ dual_review）：仅替换编辑区内容，并尽量恢复焦点
          const active = document.activeElement as HTMLElement | null;
          const focusKind = active && reviewersSection.contains(active)
            ? (active.hasAttribute('data-collab-reviewer-agent') ? 'agent'
              : active.hasAttribute('data-collab-reviewer-model') ? 'model'
              : null)
            : null;
          const focusSlot = focusKind ? active?.dataset.reviewerSlot : undefined;
          reviewersSection.dataset.strategyTag = strategy;
          reviewersSection.innerHTML = collaborationReviewersHtml({
            scope,
            policy,
            agents,
            parentAgentId,
            focusedReviewerSlot,
            disabled,
          });
          if (focusKind && focusSlot !== undefined) {
            const selector = focusKind === 'agent'
              ? `[data-collab-reviewer-agent="${scope}"][data-reviewer-slot="${focusSlot}"]`
              : `[data-collab-reviewer-model="${scope}"][data-reviewer-slot="${focusSlot}"]`;
            reviewersSection.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
          }
        }
      }
    }

    const advancedFold = popover.querySelector<HTMLDetailsElement>('[data-collab-advanced-fold]');
    if (advancedFold && prevShowReviewers !== showReviewers) {
      advancedFold.open = !showReviewers;
    }
    const advMeta = popover.querySelector<HTMLElement>('[data-collab-advanced-meta]');
    if (advMeta) {
      const nextMeta = `${checkedCount}/${agents.length} 引擎 · 上限 ${maxPerChain} 次`;
      if (advMeta.textContent !== nextMeta) advMeta.textContent = nextMeta;
    }
    const agentListEl = popover.querySelector<HTMLElement>('[data-collab-agent-list]');
    if (agentListEl) {
      const existingBoxes = [...agentListEl.querySelectorAll<HTMLInputElement>(`[data-collab-agent-opt="${scope}"]`)];
      const existingIds = existingBoxes.map(b => b.value).join('\0');
      const nextIds = agents.map(a => a.id).join('\0');
      if (existingIds !== nextIds || agentListEl.dataset.agentsSig !== agentsListSig) {
        agentListEl.dataset.agentsSig = agentsListSig;
        agentListEl.innerHTML = collabAllowedAgentListHtml(scope, agents, allowedSet, checkedCount, disabled);
      } else {
        for (const box of existingBoxes) {
          const checked = !allowedSet || allowedSet.has(box.value);
          const soleChecked = checked && checkedCount === 1 && agents.length > 1;
          box.checked = checked;
          box.disabled = disabled || soleChecked;
          if (soleChecked) box.dataset.collabSole = 'true';
          else delete box.dataset.collabSole;
        }
      }
    }
    const limitInput = popover.querySelector<HTMLInputElement>(`[data-collab-limit-input="${scope}"]`);
    if (limitInput) {
      if (document.activeElement !== limitInput) limitInput.value = String(maxPerChain);
      limitInput.disabled = disabled;
    }

    return true;
  }

  private renderSessionCollabControl(item: CockpitItem, slot: HTMLElement): void {
    if (item.workItem.archivedAt || item.session.state === 'accepted' || item.workItem.parentWorkItemId) {
      slot.hidden = true;
      slot.innerHTML = '';
      slot.dataset.collabSlotKey = '';
      return;
    }
    const agents = agentsForProject(this.data?.agents ?? [], item.workItem.projectId);
    const parentAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const collab = item.session.collaboration;
    const policy: SessionCollaborationPolicyInput = collab?.policy ?? { enabled: false, strategy: 'auto' as CollaborationStrategy, reviewers: undefined, maxDelegationsPerChain: 6 };
    const activeCount = collab?.delegations.filter(d => isActiveDelegationStatus(d.status)).length ?? 0;
    const disabled = !this.online || this.busy;
    if (this.supportsCollaborationV3()) {
      slot.hidden = false;
      this.renderV3Panel(slot, this.panelFor('session'));
      return;
    }
    const popoverOpen = this.collabPopoverScope === 'session';
    const focusedSlot = popoverOpen ? this.collabFocusedReviewerSlot : null;
    const legacyCollabMode = this.isLegacyCollabCore();
    const catalogSig = this.collabAgentsCatalogSig(agents);
    const presetsSig = this.collaborationPresets.map(p => `${p.id}:${p.name}`).join('|');
    const key = JSON.stringify([policy, parentAgentId, activeCount, popoverOpen, focusedSlot, collab?.envReady ?? null, collab?.pendingRestartNotice ?? '', disabled, legacyCollabMode, catalogSig, presetsSig]);
    slot.hidden = false;
    if (slot.dataset.collabSlotKey !== key) {
      slot.dataset.collabSlotKey = key;
      const patched = this.patchCollabControlInPlace(slot, {
        scope: 'session',
        policy,
        agents,
        parentAgentId,
        popoverOpen,
        focusedReviewerSlot: focusedSlot,
        envReady: collab?.envReady,
        pendingRestartNotice: collab?.pendingRestartNotice,
        disabled,
        activeCount,
        legacyCollabMode,
        presetsCount: this.collaborationPresets.length,
      });
      if (!patched) {
        slot.innerHTML = collaborationComposerControlHtml({
          scope: 'session',
          policy,
          agents,
          parentAgentId,
          popoverOpen,
          focusedReviewerSlot: focusedSlot,
          envReady: collab?.envReady,
          pendingRestartNotice: collab?.pendingRestartNotice,
          disabled,
          activeCount,
          legacyCollabMode,
          presets: this.collaborationPresets,
        });
      }
    }
    if (popoverOpen) this.positionCollabPopover('session');
  }

  private resolveRunningRoundStartMs(item: CockpitItem, round: SessionRound): number {
    if (round.inputs[0]?.at) {
      const parsed = Date.parse(round.inputs[0].at);
      if (Number.isFinite(parsed)) return parsed;
    }
    const key = `${item.workItem.id}:${item.stage.attempts}:${round.number}`;
    let ts = this.runningRoundStartMs.get(key);
    if (ts === undefined) {
      ts = Date.now();
      this.runningRoundStartMs.set(key, ts);
    }
    return ts;
  }

  private renderGoalBar(
    item: CockpitItem,
    engine: string,
    permissionMode: ReturnType<typeof coercePermissionMode>,
    slot: HTMLElement,
    composeWrap: HTMLElement,
  ): void {
    const scope = item.workItem.id;
    const goal = item.session.goal;
    if (!goal) {
      this.goalConfirmAgyClear.delete(scope);
      this.goalEditing.delete(scope);
      if (slot.dataset.goalKey !== '') {
        slot.dataset.goalKey = '';
        slot.dataset.goalStructKey = '';
        slot.innerHTML = '';
        slot.hidden = true;
      }
      composeWrap.classList.remove('has-goal-dock');
      return;
    }
    const archived = Boolean(item.workItem.archivedAt);
    const disabled = !this.online || archived || item.session.state === 'accepted' || item.session.state === 'elsewhere';
    const canPause = item.stage.status === 'claimed' && item.session.state !== 'interrupted' && !item.session.hibernated;
    const expanded = Boolean(this.goalExpanded.get(scope));
    const editing = this.goalEditing.get(scope);
    const confirmAgyClear = this.goalConfirmAgyClear.has(scope);
    const busy = this.busy || this.goalBusy.has(scope);
    const notice = this.goalNotices.get(scope);
    const budgetDraft = this.goalBudgetDrafts.get(scope);
    const structuralKey = JSON.stringify([
      goal.objective,
      goal.status,
      goal.statusDetail ?? '',
      goal.tokenBudget ?? null,
      goal.startedAt,
      goal.pendingAction ?? '',
      goal.longRunRemindedAt ?? '',
      Boolean(goal.needsCancelMarker),
      goal.error ?? '',
      goal.capabilities,
      engine,
      permissionMode,
      expanded,
      Boolean(editing),
      confirmAgyClear,
      busy,
      disabled,
      canPause,
      notice ?? null,
    ]);
    const renderKey = JSON.stringify([
      structuralKey,
      goal.tokensUsed ?? null,
      goal.iterations ?? null,
      goal.updatedAt,
    ]);
    const activeEl = document.activeElement;
    const editingFocused = Boolean(editing && activeEl && slot.contains(activeEl) && activeEl.closest('[data-goal-edit-form]'));
    const raiseFocused = Boolean(activeEl && slot.contains(activeEl) && activeEl.closest('[data-goal-raise-form]'));
    if (editingFocused || raiseFocused) {
      if (slot.dataset.goalStructKey === structuralKey) {
        // 仅遥测字段变化时原地更新，避免打断中文 IME 组合输入
        const elapsedEl = slot.querySelector<HTMLElement>('[data-goal-elapsed]');
        if (elapsedEl) {
          const nextElapsed = formatGoalElapsed(goal);
          if (elapsedEl.textContent !== nextElapsed) elapsedEl.textContent = nextElapsed;
        }
        const tokensEl = slot.querySelector<HTMLElement>('[data-goal-tokens]');
        if (tokensEl) {
          const nextTokens = formatGoalTokenProgress(goal) ?? '';
          if (tokensEl.textContent !== nextTokens) tokensEl.textContent = nextTokens;
        }
        slot.dataset.goalKey = renderKey;
        composeWrap.classList.toggle('has-goal-dock', !slot.hidden);
        return;
      }
      // 结构态/报错/表单切换：重绘并尽量恢复当前输入焦点与选区
      const focusSelector = activeEl?.hasAttribute('data-goal-edit-objective') ? '[data-goal-edit-objective]'
        : activeEl?.hasAttribute('data-goal-edit-budget') ? '[data-goal-edit-budget]'
        : activeEl?.hasAttribute('data-goal-raise-input') ? '[data-goal-raise-input]'
        : undefined;
      const selStart = activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement ? activeEl.selectionStart : null;
      const selEnd = activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement ? activeEl.selectionEnd : null;
      slot.dataset.goalStructKey = structuralKey;
      slot.dataset.goalKey = renderKey;
      const html = goalDockBarHtml({
        goal,
        engine,
        permissionMode,
        expanded,
        editing,
        budgetDraft,
        confirmAgyClear,
        busy,
        disabled,
        canPause,
        notice,
      });
      slot.innerHTML = html;
      slot.hidden = !html;
      if (focusSelector) {
        const nextField = slot.querySelector<HTMLInputElement | HTMLTextAreaElement>(focusSelector);
        if (nextField && !nextField.disabled) {
          nextField.focus({ preventScroll: true });
          if (selStart !== null && selEnd !== null) {
            try { nextField.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
          }
        }
      }
      composeWrap.classList.toggle('has-goal-dock', !slot.hidden);
      return;
    }
    if (slot.dataset.goalKey !== renderKey) {
      slot.dataset.goalStructKey = structuralKey;
      slot.dataset.goalKey = renderKey;
      const html = goalDockBarHtml({
        goal,
        engine,
        permissionMode,
        expanded,
        editing,
        budgetDraft,
        confirmAgyClear,
        busy,
        disabled,
        canPause,
        notice,
      });
      slot.innerHTML = html;
      slot.hidden = !html;
    }
    composeWrap.classList.toggle('has-goal-dock', !slot.hidden);
  }

  private sessionEngineOf(item: CockpitItem): string {
    const agent = this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
    return agent?.engine ?? 'claude-code';
  }

  private async runGoalMutation(
    item: CockpitItem,
    fn: () => Promise<import('../cockpit.js').GoalActionResult | void>,
  ): Promise<boolean> {
    const scope = item.workItem.id;
    if (!this.online || this.busy || this.goalBusy.has(scope)) return false;
    this.goalBusy.add(scope);
    this.goalNotices.delete(scope);
    if (this.selected === scope) this.error = '';
    this.render();
    try {
      const result = await fn();
      if (this.lifetime.signal.aborted) return false;
      const latestItem = this.data?.items.find(candidate => candidate.workItem.id === scope);
      if (result?.requiresConfirmation) {
        this.goalConfirmAgyClear.add(scope);
        this.goalExpanded.set(scope, true);
        return false;
      }
      this.goalConfirmAgyClear.delete(scope);
      if (result?.goal && latestItem) {
        this.replaceSessionItem({
          ...latestItem,
          session: { ...latestItem.session, goal: result.goal },
        });
      }
      if (result?.message) {
        this.goalNotices.set(scope, { message: result.message });
      } else if (result?.ok && result.pending && !result.goal) {
        this.goalNotices.set(scope, { message: '已排队，正在唤醒会话执行目标操作…' });
      }
      await this.refresh();
      return true;
    } catch (error) {
      if (this.lifetime.signal.aborted) return false;
      const msg = (error as Error).message;
      const latestItem = this.data?.items.find(candidate => candidate.workItem.id === scope);
      if (latestItem?.session.goal) {
        this.goalNotices.set(scope, { message: msg, error: true });
      } else if (this.selected === scope) {
        this.error = msg;
      }
      return false;
    } finally {
      this.goalBusy.delete(scope);
      if (!this.lifetime.signal.aborted) this.render();
    }
  }

  private async submitSetGoal(item: CockpitItem, objective: string, tokenBudget?: number | null): Promise<boolean> {
    const clean = objective.trim();
    if (!clean) {
      this.goalNotices.set(item.workItem.id, { message: '目标描述不能为空', error: true });
      this.render();
      return false;
    }
    return this.runGoalMutation(item, async () => {
      if (typeof this.client.setSessionGoal !== 'function') throw new Error('当前核心版本不支持目标模式接口');
      const result = await this.client.setSessionGoal(item.stage.id, item.stage.attempts, {
        objective: clean,
        ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      });
      this.goalEditing.delete(item.workItem.id);
      return result;
    });
  }

  private async submitPauseGoal(item: CockpitItem): Promise<boolean> {
    return this.runGoalMutation(item, async () => {
      if (typeof this.client.pauseSessionGoal !== 'function') throw new Error('当前核心版本不支持暂停目标');
      return this.client.pauseSessionGoal(item.stage.id, item.stage.attempts);
    });
  }

  private async submitResumeGoal(item: CockpitItem, tokenBudget?: number | null): Promise<boolean> {
    return this.runGoalMutation(item, async () => {
      if (typeof this.client.resumeSessionGoal !== 'function') throw new Error('当前核心版本不支持恢复目标');
      const result = await this.client.resumeSessionGoal(
        item.stage.id,
        item.stage.attempts,
        tokenBudget !== undefined ? { tokenBudget } : undefined,
      );
      this.goalBudgetDrafts.delete(item.workItem.id);
      return result;
    });
  }

  private async submitClearGoal(item: CockpitItem, confirmInterrupt: boolean): Promise<boolean> {
    const scope = item.workItem.id;
    return this.runGoalMutation(item, async () => {
      if (typeof this.client.clearSessionGoal !== 'function') throw new Error('当前核心版本不支持解除目标');
      const result = await this.client.clearSessionGoal(item.stage.id, item.stage.attempts, {
        confirmInterrupt,
      });
      if (result.ok && !result.pending && !result.requiresConfirmation && !result.goal) {
        const latestItem = this.data?.items.find(candidate => candidate.workItem.id === scope);
        if (latestItem) {
          const nextSession = { ...latestItem.session };
          delete nextSession.goal;
          this.replaceSessionItem({ ...latestItem, session: nextSession });
        }
        this.goalExpanded.delete(scope);
        this.goalEditing.delete(scope);
        this.goalBudgetDrafts.delete(scope);
        this.goalNotices.delete(scope);
      }
      return result;
    });
  }

  private async submitGoalEditForm(form: HTMLFormElement): Promise<void> {
    const item = this.current;
    if (!item || !item.session.goal) return;
    const scope = item.workItem.id;
    const fields = new FormData(form);
    const objective = String(fields.get('objective') ?? '').trim();
    if (!objective) {
      this.goalNotices.set(scope, { message: '目标描述不能为空', error: true });
      this.render();
      return;
    }
    let tokenBudget: number | null | undefined;
    if (item.session.goal.capabilities.supportsTokenBudget) {
      const rawBudget = String(fields.get('tokenBudget') ?? '').trim();
      const parsed = parseTokenBudgetInput(rawBudget);
      if (parsed === undefined) {
        this.goalNotices.set(scope, { message: 'Token 预算格式无效，请输入如 200k、1m 或留空表示不限', error: true });
        this.render();
        return;
      }
      tokenBudget = parsed;
    }
    await this.submitSetGoal(item, objective, tokenBudget);
  }

  private async submitGoalRaiseBudgetForm(form: HTMLFormElement): Promise<void> {
    const item = this.current;
    if (!item || !item.session.goal) return;
    const scope = item.workItem.id;
    const fields = new FormData(form);
    const rawBudget = String(fields.get('tokenBudget') ?? '').trim();
    const parsed = parseTokenBudgetInput(rawBudget);
    if (parsed === undefined) {
      this.goalNotices.set(scope, { message: 'Token 预算格式无效，请输入如 400k、1m 或留空表示不限', error: true });
      this.render();
      return;
    }
    await this.submitResumeGoal(item, parsed);
  }

  /**
   * 增量协调 `[data-session-log]` 的 DOM：
   * - 已结束且未变更的轮次 `<article>` 原样复用（跳过 Markdown 解析、DOM 重建与图片重水合）；
   * - 运行中的轮次原地增量更新 `<details class="session-process">` 内的块与工具步骤，保留 `<summary>` 与折叠节点引用，
   *   避免高频 SSE 推流时打断点击与重排整条日志。
   */
  private patchSessionLog(
    log: HTMLElement,
    item: CockpitItem,
    engine: string,
    visibleRounds: SessionRound[],
    pendingInputs: SessionInput[],
    systemEvents: readonly SessionSystemEvent[],
    opts: {
      hasOlder: boolean;
      historyLoading: boolean;
      dismissedSystemEvents: ReadonlySet<string>;
      expandedUserMsgs: ReadonlySet<string>;
      expandedDiffCards: ReadonlySet<number>;
      showAllDiffCards: ReadonlySet<number>;
      expandedGoalContRounds: ReadonlySet<number>;
    },
  ): boolean {
    const doc = log.ownerDocument;
    const { session } = item;
    // 改动前记下滚动状态：跟随最新时改完贴底，否则记下视口顶边处的内容，改完放回原位
    const scrollKeeper = this.scrollKeeper(log);
    scrollKeeper.beforeChange();

    let existingOlder: HTMLElement | undefined;
    let existingQueued: HTMLElement | undefined;
    let existingEmpty: HTMLElement | undefined;
    const existingStrips = new Map<string, HTMLElement>();
    const existingDividers = new Map<string, HTMLElement>();
    const existingRounds = new Map<string, HTMLElement>();
    const existingDelegationSlots = new Map<string, HTMLElement>();
    const domOpenTurns = new Set<string>();
    for (const child of log.children) {
      const el = child as HTMLElement;
      if (el.hasAttribute('data-session-load-older')) existingOlder = el;
      else if (el.classList.contains('session-queued')) existingQueued = el;
      else if (el.hasAttribute('data-session-empty')) existingEmpty = el;
      else if (el.dataset.systemSlot !== undefined) existingStrips.set(el.dataset.systemSlot, el);
      else if (el.dataset.delegationsSlot !== undefined) existingDelegationSlots.set(el.dataset.delegationsSlot, el);
      else if (el.dataset.handoffDivider !== undefined) existingDividers.set(el.dataset.handoffDivider, el);
      else if (el.dataset.round !== undefined) {
        existingRounds.set(el.dataset.round, el);
        const proc = findDirectChild(el, c => c.classList.contains('session-process')) as HTMLDetailsElement | undefined;
        if (proc?.open && proc.dataset.turn !== undefined) domOpenTurns.add(proc.dataset.turn);
      }
    }

    // 计算各轮次过程区展开态：运行中默认展开；刚结束时若用户未在运行中展开过内部步骤则自动收起
    const openTurns = new Set<string>();
    for (const round of visibleRounds) {
      const numStr = String(round.number);
      const turnKey = `${item.workItem.id}:${round.number}`;
      if (round.state === 'running') {
        this.previouslyRunningTurns.add(turnKey);
        if (!this.manualClosedTurns.has(turnKey)) openTurns.add(numStr);
      } else {
        this.runningRoundStartMs.delete(`${item.workItem.id}:${item.stage.attempts}:${round.number}`);
        if (this.previouslyRunningTurns.has(turnKey)) {
          this.previouslyRunningTurns.delete(turnKey);
          this.manualClosedTurns.delete(turnKey);
          if (this.manualOpenTurns.has(turnKey)) openTurns.add(numStr);
        } else if (
          this.manualOpenTurns.has(turnKey)
          || (domOpenTurns.has(numStr) && !this.manualClosedTurns.has(turnKey))
          || (round.goalContinuation && !round.conclusion && opts.expandedGoalContRounds.has(round.number) && !this.manualClosedTurns.has(turnKey))
        ) {
          openTurns.add(numStr);
        }
      }
    }

    const lastRoundNumber = visibleRounds.at(-1)?.number ?? 0;
    const normalizedEvents = normalizeSystemEvents(systemEvents, lastRoundNumber, opts.dismissedSystemEvents);
    const { byAfterRound, trailing: trailingEvents } = partitionSystemEvents(normalizedEvents, visibleRounds, opts.hasOlder);
    const distinctAgents = new Set(visibleRounds.map(r => r.agent?.id).filter(Boolean));
    const showSpeaker = visibleRounds.some(r => Boolean(r.handoff)) || distinctAgents.size > 1;
    const speaker = engineLabel(engine);

    const desired: HTMLElement[] = [];
    let mutated = false;
    let diffCardChanged = false;

    const partitionedDelegations = partitionSessionDelegations(
      session.collaboration?.delegations ?? [],
      visibleRounds,
      opts.hasOlder,
    );
    const delegationsByRound = partitionedDelegations.byRound;
    const activeWorkbench = activeWorkbenchTab(this.workbench);
    const activeDlgId = activeWorkbench?.kind === 'delegation' ? activeWorkbench.delegationId : undefined;
    const projectAgents = agentsForProject(this.data?.agents ?? [], item.workItem.projectId);
    const parentAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const parentAgentObj = projectAgents.find(a => a.id === parentAgentId) ?? this.data?.agents.find(a => a.id === parentAgentId);
    const parentAgentDisplayName = agentDisplayName(parentAgentObj, engine);
    const reconcileDelegationSlot = (slotKey: string, list: readonly DelegationRecord[], round?: SessionRound, isLatestRound = false) => {
      const isCallbackRound = Boolean(round && round.inputs.length > 0 && round.inputs.every(inp => isCollabCallbackText(inp.text)));
      // 本轮已有真实委派记录时不再在卡片上方重复堆叠工序进度条；仅在 0 委派最新轮按需渲染克制漏检尾注
      const stepperHtml = !list.length && round && !item.workItem.parentWorkItemId
        ? roundCollaborationStepperHtml({
          round,
          delegations: list,
          collab: session.collaboration,
          agents: projectAgents.length ? projectAgents : (this.data?.agents ?? []),
          parentAgentId,
          parentAgentName: parentAgentDisplayName,
          isCallbackRound,
          isLatestRound,
          dismissed: this.dismissedMissedReviewRounds.has(`${item.workItem.id}:${item.stage.attempts}:${round.number}`),
          busy: !this.online || this.busy,
        })
        : '';
      if (!list.length && !stepperHtml) return;
      const dKey = JSON.stringify([
        activeDlgId ?? '',
        !this.online || this.busy,
        contentSignature(stepperHtml),
        list.map(d => [d.id, d.task?.revision, d.deliveredToParent, d.status, d.title, d.targetAgentId, d.execution, d.faultKind, d.targetModel, d.targetEffort, d.mode, d.continuedFromRun, d.changedFilesCount, d.readonlyBreachFiles, contentSignature(d.livePreview), contentSignature(d.conclusion), contentSignature(d.error), d.finishedAt, this.expandedDelegationConclusions.has(d.id)]),
      ]);
      const prev = existingDelegationSlots.get(slotKey);
      if (prev && prev.dataset.delegationsKey === dKey) {
        desired.push(prev);
        return;
      }
      const cardsHtml = list.length
        ? delegationFeedCardsHtml(list, this.data?.agents ?? [], {
          activeDelegationId: activeDlgId,
          expandedConclusionIds: this.expandedDelegationConclusions,
          busy: !this.online || this.busy,
          renderMarkdown: sessionMarkdown,
        })
        : '';
      const next = htmlToElement(doc, `<div class="session-delegations-slot" data-delegations-slot="${esc(slotKey)}">${stepperHtml}${cardsHtml}</div>`);
      next.dataset.delegationsKey = dKey;
      desired.push(next);
      mutated = true;
    };

    const reconcileSystemStrip = (slot: string, events: readonly DisplaySystemEvent[]) => {
      if (!events.length) return;
      const sKey = systemStripRenderKey(events);
      const prev = existingStrips.get(slot);
      if (prev && prev.dataset.stripKey === sKey) {
        desired.push(prev);
        return;
      }
      const openSystemDetails = prev
        ? new Set([...prev.querySelectorAll<HTMLDetailsElement>('details[open][data-system-detail]')].map(details => details.dataset.systemDetail!))
        : new Set<string>();
      const next = htmlToElement(doc, sessionSystemEventsHtml(events, openSystemDetails, slot));
      next.dataset.stripKey = sKey;
      desired.push(next);
      mutated = true;
    };

    if (opts.hasOlder) {
      const olderKey = opts.historyLoading ? '1' : '0';
      if (existingOlder && existingOlder.dataset.loading === olderKey) {
        desired.push(existingOlder);
      } else {
        const btn = htmlToElement(doc, `<button class="btn-line session-history-more" type="button" data-session-load-older${opts.historyLoading ? ' disabled' : ''}>${opts.historyLoading ? '正在加载…' : '加载更早轮次'}</button>`);
        btn.dataset.loading = olderKey;
        desired.push(btn);
        mutated = true;
      }
    }

    reconcileSystemStrip('0', byAfterRound.get(0) ?? []);
    for (const group of partitionedDelegations.leadingGroups) {
      reconcileDelegationSlot(`leading:${group[0].parentRoundNumber}`, group);
    }

    const hasMobileInputs = visibleRounds.some(r => r.inputs.some(inp => inp.actor?.startsWith('mobile:')))
      || pendingInputs.some(inp => inp.actor?.startsWith('mobile:'));
    if (hasMobileInputs && !this.mobileDeviceNames && !this.mobileDeviceNamesPending) {
      this.mobileDeviceNamesPending = true;
      void this.client.mobileDevices().then(res => {
        this.mobileDeviceNames = new Map(res.devices.map(d => [d.deviceId, d.deviceName]));
        if (!this.lifetime.signal.aborted) {
          this.logKey = '';
          this.render();
        }
      }).catch(() => undefined).finally(() => {
        this.mobileDeviceNamesPending = false;
      });
    }

    for (let roundIdx = 0; roundIdx < visibleRounds.length; roundIdx++) {
      const round = visibleRounds[roundIdx];
      const numStr = String(round.number);
      const isLatestRound = roundIdx === visibleRounds.length - 1;
      const processOpen = openTurns.has(numStr);
      const roundSpeaker = round.agent ? this.agentName(round.agent.id) : speaker;

      if (round.handoff) {
        const dividerText = handoffDividerText(round.handoff, round.number, id => this.agentName(id));
        const prevDiv = existingDividers.get(numStr);
        if (prevDiv && prevDiv.dataset.dividerText === dividerText) {
          desired.push(prevDiv);
        } else {
          const divEl = htmlToElement(doc, `<div class="session-handoff-divider" role="separator" data-handoff-divider="${round.number}"><span>${esc(dividerText)}</span></div>`);
          divEl.dataset.dividerText = dividerText;
          desired.push(divEl);
          mutated = true;
        }
      }

      const faultCanAct = this.online && !this.busy && !item.workItem.archivedAt && session.state !== 'accepted' && session.state !== 'elsewhere' && session.state !== 'running' && item.stage.status !== 'ready';
      const altAccount = round.error && (round.error.kind === 'auth' || round.error.kind === 'quota')
        ? this.findAlternateReadyAccount(item, engine, round.error.accountId)
        : undefined;
      const faultCtx: RoundFaultRenderContext = { engine, canAct: faultCanAct, ...(altAccount ? { altAccount } : {}) };
      const faultCtxKey = (round.state === 'interrupted' || Boolean(round.error)) ? `${engine}:${faultCanAct ? 1 : 0}:${altAccount?.id ?? ''}` : '';
      const rKey = roundRenderKey(round, isLatestRound, showSpeaker, roundSpeaker, this.expandedOutputs, opts.expandedUserMsgs, opts.expandedDiffCards, opts.showAllDiffCards, session.worktree, opts.expandedGoalContRounds, this.mobileDeviceNames, faultCtxKey);
      const prevArticle = existingRounds.get(numStr);
      if (prevArticle && prevArticle.dataset.renderKey === rKey) {
        desired.push(prevArticle);
      } else if (prevArticle && prevArticle.dataset.state === 'running' && round.state === 'running') {
        const patchResult = this.patchRunningRoundElement(prevArticle, round, {
          isLatestRound,
          showSpeaker,
          roundSpeaker,
          processOpen,
          expandedUserMsgs: opts.expandedUserMsgs,
          expandedDiffCards: opts.expandedDiffCards,
          showAllDiffCards: opts.showAllDiffCards,
          worktree: session.worktree,
        });
        prevArticle.dataset.renderKey = rKey;
        if (patchResult.mutated) mutated = true;
        if (patchResult.diffCardChanged) diffCardChanged = true;
        desired.push(prevArticle);
      } else {
        const { openSteps, openGroups, closedImageGroups } = collectRoundOpenState(prevArticle);
        const article = htmlToElement(doc, roundArticleHtml(round, {
          isLatestRound,
          showSpeaker,
          roundSpeaker,
          processOpen,
          expandedOutputs: this.expandedOutputs,
          openSteps,
          openGroups,
          closedImageGroups,
          expandedUserMsgs: opts.expandedUserMsgs,
          expandedDiffCards: opts.expandedDiffCards,
          showAllDiffCards: opts.showAllDiffCards,
          expandedGoalContRounds: opts.expandedGoalContRounds,
          worktree: session.worktree,
          mobileDeviceNames: this.mobileDeviceNames,
          faultCtx,
          ...(round.state === 'running' ? { runningStartMs: this.resolveRunningRoundStartMs(item, round) } : {}),
        }));
        article.dataset.renderKey = rKey;
        article.dataset.inputsKey = roundInputsRenderKey(round, opts.expandedUserMsgs, this.mobileDeviceNames);
        if (round.state === 'running') this.stampRunningRoundKeys(article, round, session.worktree);
        this.hydrateAttachmentPreviews(article);
        this.hydrateFileImages(article);
        desired.push(article);
        mutated = true;
        if (round.diff && !round.diff.error && round.diff.files) diffCardChanged = true;
      }

      reconcileSystemStrip(numStr, byAfterRound.get(round.number) ?? []);
      reconcileDelegationSlot(numStr, delegationsByRound.get(round.number) ?? [], round, isLatestRound);
    }

    reconcileSystemStrip('trailing', trailingEvents);
    for (const group of partitionedDelegations.trailingGroups) {
      reconcileDelegationSlot(`trailing:${group[0].parentRoundNumber}`, group);
    }

    if (pendingInputs.length) {
      const tagFor = (input: SessionInput): string => input.delivered
        ? '等待这一轮读取'
        : engine === 'agy' && session.state === 'running'
          ? '等待当前轮结束后开始'
          : '正在送达';
      const queuedKey = JSON.stringify(pendingInputs.map(input => {
        const ext = input as SessionInput & { localId?: string; failedError?: string };
        return [input.seq, input.delivered, tagFor(input), input.actor ? formatMobileActor(input.actor, this.mobileDeviceNames) : '', contentSignature(input.text), input.attachments?.map(att => att.id ?? att.name), ext.localId ?? '', ext.failedError ?? '', this.online];
      }));
      if (existingQueued && existingQueued.dataset.queuedKey === queuedKey) {
        desired.push(existingQueued);
      } else {
        const queuedHtml = pendingInputs.map(input => {
          const ext = input as SessionInput & { localId?: string; failedError?: string };
          const sourceTag = mobileInputSourceTag(input.actor, this.mobileDeviceNames);
          if (ext.failedError && ext.localId) {
            return `<div class="session-user-row has-fault" data-local-failed="${esc(ext.localId)}">
              <button type="button" class="session-user-fault-dot is-network" data-local-retry="${esc(ext.localId)}" aria-label="发送失败，点击重试" title="${esc(`${ext.failedError} · 点击重试`)}"${this.online ? '' : ' disabled'}>${SVG_FAULT_ALERT}</button>
              <div class="session-user is-fault">${sourceTag}${input.text ? `<div class="session-user-body">${esc(input.text)}</div>` : ''}${input.attachments?.length ? `<div class="session-queued-meta">附件 ${esc(input.attachments.map(att => att.name).join('、'))}</div>` : ''}</div>
            </div>
            <div class="session-round-fault is-network" data-local-fault-bar="${esc(ext.localId)}" role="status">
              <div class="session-round-fault-main">
                <span class="session-round-fault-icon">${SVG_FAULT_ALERT}</span>
                <span class="session-round-fault-text">${esc(ext.failedError)}</span>
                <span class="session-round-fault-actions">
                  <button type="button" class="session-fault-btn is-primary" data-local-retry="${esc(ext.localId)}"${this.online ? '' : ' disabled'}>重试</button>
                  <button type="button" class="session-fault-btn is-quiet" data-local-edit="${esc(ext.localId)}">放回输入框</button>
                </span>
              </div>
            </div>`;
          }
          return `<div class="session-user-row"><div class="session-user is-pending">${sourceTag}${input.text ? `<div class="session-user-body">${esc(input.text)}</div>` : ''}${input.attachments?.length ? `<div class="session-queued-meta">附件 ${esc(input.attachments.map(att => att.name).join('、'))}</div>` : ''}<span class="session-queued-tag">${tagFor(input)}</span></div></div>`;
        }).join('');
        const queuedEl = htmlToElement(doc, `<div class="session-queued" data-session-queued>${queuedHtml}</div>`);
        queuedEl.dataset.queuedKey = queuedKey;
        desired.push(queuedEl);
        mutated = true;
      }
    }

    if (!desired.length) {
      if (existingEmpty) {
        desired.push(existingEmpty);
      } else {
        desired.push(htmlToElement(doc, '<p class="setup-note" data-session-empty>正在准备会话与第一轮输入…</p>'));
        mutated = true;
      }
    }

    if (syncOrderedChildren(log, desired)) mutated = true;
    if (mutated) {
      scrollKeeper.afterChange();
      this.syncScrollBottomButton(log);
    }
    return diffCardChanged;
  }

  /** 给新创建的运行中过程区打上块与步骤的缓存键，后续增量更新即可直接跳过未变化节点。 */
  private stampProcessElementKeys(processEl: HTMLElement, round: SessionRound, worktree?: string): void {
    const body = findDirectChild(processEl, el => el.classList.contains('session-process-body'));
    if (!body) return;
    const blocks = buildProcessBlocks(round.steps, { running: true, worktree });
    const byKey = new Map<string, HTMLElement>();
    for (const child of body.children) {
      const el = child as HTMLElement;
      if (el.dataset.blockKey) byKey.set(el.dataset.blockKey, el);
    }
    for (const block of blocks) {
      const el = byKey.get(processBlockKey(block));
      if (!el) continue;
      if (block.kind === 'text') {
        el.dataset.blockVal = contentSignature(block.text);
      } else if (block.kind === 'reasoning') {
        el.dataset.blockVal = `${block.status}:${contentSignature(block.text)}`;
        el.dataset.textSig = contentSignature(block.text);
      } else if (block.kind === 'compact') {
        el.dataset.blockVal = `${block.status}:${block.label}`;
      } else if (block.kind === 'goal_check') {
        el.dataset.blockVal = `${block.status}:${block.label}:${block.detail ?? ''}`;
      } else if (block.kind === 'images') {
        el.dataset.blockVal = block.images.map(img => img.path).join('\0');
      } else if (block.kind === 'running') {
        stampStepElementKeys(el, block.step, this.expandedOutputs, worktree, false, true);
      } else if (block.single) {
        stampStepElementKeys(el, block.steps[0], this.expandedOutputs, worktree, false, false);
      } else {
        el.dataset.groupIcon = block.icon;
        el.dataset.groupLabel = block.label;
        const childrenBox = findDirectChild(el, c => c.classList.contains('session-tree-children'));
        if (childrenBox) {
          const stepById = new Map(block.steps.map(step => [step.id, step]));
          for (const childEl of childrenBox.children) {
            const stepEl = childEl as HTMLElement;
            const step = stepEl.dataset.step ? stepById.get(stepEl.dataset.step) : undefined;
            if (step) stampStepElementKeys(stepEl, step, this.expandedOutputs, worktree, true, false);
          }
        }
      }
    }
  }

  /** 给新创建的运行中轮次打上块与步骤的缓存键，后续增量更新即可直接跳过未变化节点。 */
  private stampRunningRoundKeys(article: HTMLElement, round: SessionRound, worktree?: string): void {
    const processEl = findDirectChild(article, el => el.classList.contains('session-process'));
    if (processEl) this.stampProcessElementKeys(processEl, round, worktree);
  }

  /** 原地增量修补运行中的 `<article class="session-round">`，保留 `<summary>` 与未变更工具步骤节点。 */
  private patchRunningRoundElement(
    article: HTMLElement,
    round: SessionRound,
    opts: {
      isLatestRound: boolean;
      showSpeaker: boolean;
      roundSpeaker: string;
      processOpen: boolean;
      expandedUserMsgs: ReadonlySet<string>;
      expandedDiffCards: ReadonlySet<number>;
      showAllDiffCards: ReadonlySet<number>;
      worktree?: string;
    },
  ): { mutated: boolean; diffCardChanged: boolean } {
    const doc = article.ownerDocument;
    let mutated = false;
    let diffCardChanged = false;
    let cachedOpenState: ReturnType<typeof collectRoundOpenState> | undefined;
    const openState = () => (cachedOpenState ??= collectRoundOpenState(article));
    const existingInputRows: HTMLElement[] = [];
    let existingProcess: HTMLDetailsElement | undefined;
    let existingAnswer: HTMLElement | undefined;
    let existingDiff: HTMLElement | undefined;
    for (const child of article.children) {
      const el = child as HTMLElement;
      if (el.classList.contains('session-user-row') || el.classList.contains('session-goal-cont-head')) existingInputRows.push(el);
      else if (el.classList.contains('session-process')) existingProcess = el as HTMLDetailsElement;
      else if (el.classList.contains('session-answer')) existingAnswer = el;
      else if (el.classList.contains('session-diff-card') || el.classList.contains('session-diff-error')) existingDiff = el;
    }

    const desiredChildren: HTMLElement[] = [];

    // 1. 用户消息气泡：仅在 inputsKey 变更时更新
    const nextInputsKey = roundInputsRenderKey(round, opts.expandedUserMsgs, this.mobileDeviceNames);
    const expectedRowCount = round.goalContinuation && !round.inputs.length ? 1 : round.inputs.length;
    if (article.dataset.inputsKey === nextInputsKey && existingInputRows.length === expectedRowCount) {
      desiredChildren.push(...existingInputRows);
    } else {
      const rows = htmlToElements(doc, roundInputsHtml(round, opts.expandedUserMsgs, this.mobileDeviceNames));
      for (const row of rows) this.hydrateAttachmentPreviews(row);
      article.dataset.inputsKey = nextInputsKey;
      desiredChildren.push(...rows);
      mutated = true;
    }

    // 2. 运行过程区 <details class="session-process">：原样保留 <details> 和 <summary>
    const blocks = buildProcessBlocks(round.steps, { running: true, worktree: opts.worktree });
    const thinkingLabel = thinkingStatusLabel(round.thinkingTokens);
    if (!existingProcess) {
      const state = openState();
      const created = htmlToElement(doc, roundProcessHtml(round, opts.processOpen, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree)) as HTMLDetailsElement;
      this.stampProcessElementKeys(created, round, opts.worktree);
      this.hydrateFileImages(created);
      existingProcess = created;
      desiredChildren.push(created);
      mutated = true;
    } else {
      if (existingProcess.open !== opts.processOpen) {
        existingProcess.dataset.renderedOpen = opts.processOpen ? 'true' : 'false';
        existingProcess.open = opts.processOpen;
      }
      const body = findDirectChild(existingProcess, el => el.classList.contains('session-process-body'));
      if (body) {
        const existingBlocks = new Map<string, HTMLElement>();
        for (const child of body.children) {
          const el = child as HTMLElement;
          if (el.dataset.blockKey) existingBlocks.set(el.dataset.blockKey, el);
        }
        const desiredBodyNodes: HTMLElement[] = [];
        for (const block of blocks) {
          const bKey = processBlockKey(block);
          const prev = existingBlocks.get(bKey);
          if (block.kind === 'activity' && !block.single) {
            if (prev) {
              const summary = findDirectChild(prev, c => c.tagName === 'SUMMARY');
              if (summary) {
                if (prev.dataset.groupIcon !== block.icon) {
                  prev.dataset.groupIcon = block.icon;
                  const iconEl = summary.querySelector<HTMLElement>('.session-flow-icon');
                  if (iconEl) iconEl.innerHTML = activityIconHtml(block.icon);
                  mutated = true;
                }
                if (prev.dataset.groupLabel !== block.label) {
                  prev.dataset.groupLabel = block.label;
                  const labelEl = summary.querySelector<HTMLElement>('.session-flow-label');
                  if (labelEl) labelEl.textContent = block.label;
                  mutated = true;
                }
              }
              const childrenBox = findDirectChild(prev, c => c.classList.contains('session-tree-children'));
              if (childrenBox) {
                const existingSteps = new Map<string, HTMLElement>();
                for (const child of childrenBox.children) {
                  const sEl = child as HTMLElement;
                  if (sEl.dataset.step) existingSteps.set(sEl.dataset.step, sEl);
                }
                const desiredSteps: HTMLElement[] = [];
                for (const step of block.steps) {
                  const prevStep = existingSteps.get(step.id);
                  if (prevStep) {
                    if (patchToolStepElement(prevStep, step, this.expandedOutputs, opts.worktree, true, false)) mutated = true;
                    desiredSteps.push(prevStep);
                  } else {
                    const stepEl = htmlToElement(doc, stepHtml(step, this.expandedOutputs, openState().openSteps, opts.worktree, true));
                    stampStepElementKeys(stepEl, step, this.expandedOutputs, opts.worktree, true, false);
                    desiredSteps.push(stepEl);
                    mutated = true;
                  }
                }
                if (syncOrderedChildren(childrenBox, desiredSteps)) mutated = true;
              }
              desiredBodyNodes.push(prev);
            } else {
              const state = openState();
              const groupEl = htmlToElement(doc, processBlockHtml(block, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree));
              groupEl.dataset.groupIcon = block.icon;
              groupEl.dataset.groupLabel = block.label;
              const childrenBox = findDirectChild(groupEl, c => c.classList.contains('session-tree-children'));
              if (childrenBox) {
                const stepById = new Map(block.steps.map(step => [step.id, step]));
                for (const child of childrenBox.children) {
                  const stepEl = child as HTMLElement;
                  const step = stepEl.dataset.step ? stepById.get(stepEl.dataset.step) : undefined;
                  if (step) stampStepElementKeys(stepEl, step, this.expandedOutputs, opts.worktree, true, false);
                }
              }
              desiredBodyNodes.push(groupEl);
              mutated = true;
            }
          } else if (block.kind === 'running') {
            if (prev) {
              if (patchToolStepElement(prev, block.step, this.expandedOutputs, opts.worktree, false, true)) mutated = true;
              desiredBodyNodes.push(prev);
            } else {
              const state = openState();
              const runEl = htmlToElement(doc, processBlockHtml(block, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree));
              stampStepElementKeys(runEl, block.step, this.expandedOutputs, opts.worktree, false, true);
              desiredBodyNodes.push(runEl);
              mutated = true;
            }
          } else if (block.kind === 'activity' && block.single) {
            const step = block.steps[0];
            if (prev) {
              if (patchToolStepElement(prev, step, this.expandedOutputs, opts.worktree, false, false)) mutated = true;
              desiredBodyNodes.push(prev);
            } else {
              const state = openState();
              const singleEl = htmlToElement(doc, processBlockHtml(block, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree));
              stampStepElementKeys(singleEl, step, this.expandedOutputs, opts.worktree, false, false);
              desiredBodyNodes.push(singleEl);
              mutated = true;
            }
          } else if (block.kind === 'text') {
            const valKey = contentSignature(block.text);
            if (prev && prev.dataset.blockVal === valKey) {
              desiredBodyNodes.push(prev);
            } else if (prev) {
              const hasImages = patchStreamingMarkdownDom(prev, block.text, true);
              prev.dataset.blockVal = valKey;
              if (hasImages) this.hydrateFileImages(prev);
              desiredBodyNodes.push(prev);
              mutated = true;
            } else {
              const state = openState();
              const textEl = htmlToElement(doc, processBlockHtml(block, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree));
              textEl.dataset.blockVal = valKey;
              this.hydrateFileImages(textEl);
              desiredBodyNodes.push(textEl);
              mutated = true;
            }
          } else if (block.kind === 'reasoning') {
            const textSig = contentSignature(block.text);
            const valKey = `${block.status}:${textSig}`;
            if (prev && prev.dataset.blockVal === valKey) {
              desiredBodyNodes.push(prev);
            } else if (prev) {
              const isRunning = block.status === 'running';
              const preview = compactLine(block.text.split('\n').find(line => line.trim()) ?? block.text, 72);
              const label = isRunning ? (preview ? `正在思考 · ${preview}` : '正在思考…') : (preview ? `思考 · ${preview}` : '思考过程');
              prev.classList.toggle('is-running', isRunning);
              const summary = findDirectChild(prev, c => c.tagName === 'SUMMARY');
              if (summary) {
                summary.classList.toggle('is-running', isRunning);
                const iconEl = summary.querySelector<HTMLElement>('.session-flow-icon');
                if (iconEl) {
                  const nextSpin = isRunning ? '1' : '0';
                  if (iconEl.dataset.spin !== nextSpin) {
                    iconEl.dataset.spin = nextSpin;
                    iconEl.classList.toggle('is-spin', isRunning);
                    iconEl.innerHTML = isRunning ? FLOW_ICONS.spinner : FLOW_ICONS.reasoning;
                  }
                }
                const labelEl = summary.querySelector<HTMLElement>('.session-flow-label');
                if (labelEl && labelEl.textContent !== label) labelEl.textContent = label;
              }
              if (prev.dataset.textSig !== textSig) {
                prev.dataset.textSig = textSig;
                const rBody = findDirectChild(prev, c => c.classList.contains('session-reasoning-body'));
                if (rBody) {
                  const hasImages = patchStreamingMarkdownDom(rBody, block.text, isRunning);
                  if (hasImages) this.hydrateFileImages(rBody);
                }
              }
              if (isRunning && !(prev as HTMLDetailsElement).open) {
                prev.dataset.renderedOpen = 'true';
                (prev as HTMLDetailsElement).open = true;
              }
              prev.dataset.blockVal = valKey;
              desiredBodyNodes.push(prev);
              mutated = true;
            } else {
              const state = openState();
              const reasonEl = htmlToElement(doc, processBlockHtml(block, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree));
              reasonEl.dataset.blockVal = valKey;
              reasonEl.dataset.textSig = textSig;
              this.hydrateFileImages(reasonEl);
              desiredBodyNodes.push(reasonEl);
              mutated = true;
            }
          } else if (block.kind === 'compact') {
            const valKey = `${block.status}:${block.label}`;
            if (prev && prev.dataset.blockVal === valKey) {
              desiredBodyNodes.push(prev);
            } else {
              const state = openState();
              const compactEl = htmlToElement(doc, processBlockHtml(block, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree));
              compactEl.dataset.blockVal = valKey;
              desiredBodyNodes.push(compactEl);
              mutated = true;
            }
          } else if (block.kind === 'goal_check') {
            const valKey = `${block.status}:${block.label}:${block.detail ?? ''}`;
            if (prev && prev.dataset.blockVal === valKey) {
              desiredBodyNodes.push(prev);
            } else {
              const state = openState();
              const checkEl = htmlToElement(doc, processBlockHtml(block, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree));
              checkEl.dataset.blockVal = valKey;
              desiredBodyNodes.push(checkEl);
              mutated = true;
            }
          } else if (block.kind === 'images') {
            const valKey = block.images.map(img => img.path).join('\0');
            if (prev && prev.dataset.blockVal === valKey) {
              desiredBodyNodes.push(prev);
            } else {
              const state = openState();
              const imgEl = htmlToElement(doc, processBlockHtml(block, this.expandedOutputs, state.openSteps, state.openGroups, state.closedImageGroups, opts.worktree));
              imgEl.dataset.blockVal = valKey;
              this.hydrateFileImages(imgEl);
              desiredBodyNodes.push(imgEl);
              mutated = true;
            }
          }
        }
        if (thinkingLabel) {
          const prevThinking = existingBlocks.get('__thinking__');
          if (prevThinking) {
            const labelEl = prevThinking.querySelector<HTMLElement>('.session-flow-label');
            if (labelEl && labelEl.textContent !== thinkingLabel) {
              labelEl.textContent = thinkingLabel;
              mutated = true;
            }
            desiredBodyNodes.push(prevThinking);
          } else {
            desiredBodyNodes.push(htmlToElement(doc, `<div class="session-flow-row is-running session-thinking-row" data-block-key="__thinking__"><span class="session-flow-icon is-spin" aria-hidden="true">${FLOW_ICONS.spinner}</span><span class="session-flow-label">${esc(thinkingLabel)}</span></div>`));
            mutated = true;
          }
        } else if (!blocks.length) {
          const prevEmpty = existingBlocks.get('__empty__');
          if (prevEmpty) {
            desiredBodyNodes.push(prevEmpty);
          } else {
            desiredBodyNodes.push(htmlToElement(doc, '<div class="session-flow-row is-running" data-block-key="__empty__"><span class="session-flow-icon is-spin" aria-hidden="true">' + FLOW_ICONS.spinner + '</span><span class="session-flow-label">正在准备这一轮…</span></div>'));
            mutated = true;
          }
        }
        if (syncOrderedChildren(body, desiredBodyNodes)) mutated = true;
      }
      desiredChildren.push(existingProcess);
    }

    // 3. 结论（运行中通常为空；若流式追加则原地更新 .session-markdown，避免销毁外层容器）
    if (round.conclusion) {
      const answerMetaKey = JSON.stringify([opts.showSpeaker, opts.roundSpeaker, round.state === 'question' || round.state === 'waiting', round.intervention ?? null]);
      const answerKey = `${answerMetaKey}\0${contentSignature(round.conclusion)}`;
      if (existingAnswer && existingAnswer.dataset.answerKey === answerKey) {
        desiredChildren.push(existingAnswer);
      } else if (existingAnswer && existingAnswer.dataset.answerMetaKey === answerMetaKey) {
        const mdEl = findDirectChild(existingAnswer, c => c.classList.contains('session-markdown'));
        if (mdEl) {
          const hasImages = patchStreamingMarkdownDom(mdEl, round.conclusion, true);
          existingAnswer.dataset.answerKey = answerKey;
          if (hasImages) this.hydrateFileImages(mdEl);
          desiredChildren.push(existingAnswer);
          mutated = true;
        } else {
          const answerEl = htmlToElement(doc, roundAnswerHtml(round, opts.showSpeaker, opts.roundSpeaker));
          answerEl.dataset.answerKey = answerKey;
          answerEl.dataset.answerMetaKey = answerMetaKey;
          this.hydrateFileImages(answerEl);
          desiredChildren.push(answerEl);
          mutated = true;
        }
      } else {
        const answerEl = htmlToElement(doc, roundAnswerHtml(round, opts.showSpeaker, opts.roundSpeaker));
        answerEl.dataset.answerKey = answerKey;
        answerEl.dataset.answerMetaKey = answerMetaKey;
        this.hydrateFileImages(answerEl);
        desiredChildren.push(answerEl);
        mutated = true;
      }
    }

    // 4. 变更卡片（运行中通常为空）
    const diffHtml = sessionRoundDiffHtml(round, opts.isLatestRound, opts.expandedDiffCards, opts.showAllDiffCards);
    if (diffHtml) {
      const diffKey = JSON.stringify([round.diff, opts.isLatestRound, opts.expandedDiffCards.has(round.number), opts.showAllDiffCards.has(round.number)]);
      if (existingDiff && existingDiff.dataset.diffCardKey === diffKey) {
        desiredChildren.push(existingDiff);
      } else {
        const diffEl = htmlToElement(doc, diffHtml);
        diffEl.dataset.diffCardKey = diffKey;
        desiredChildren.push(diffEl);
        mutated = true;
        diffCardChanged = true;
      }
    }

    if (syncOrderedChildren(article, desiredChildren)) mutated = true;
    return { mutated, diffCardChanged };
  }

  private terminalKey(item: CockpitItem): string {
    return `${item.stage.id}:${item.stage.attempts}:${item.session.handoff?.at ?? ''}`;
  }

  private renderRecovery(item: CockpitItem, resumeCommand: string): string {
    const { session } = item;
    const enabled = this.online && !this.busy;
    const unloaded = isWorktreeUnloaded(item);
    const restartLabel = session.restart?.kind === 'switch' ? '重试交接' : '重新开始';
    if (item.workItem.archivedAt && session.state !== 'accepted' && session.state !== 'elsewhere') {
      const archivedNote = unloaded
        ? '工作区目录已释放，完整对话与改动快照已保留；取消归档或续接时会自动恢复原路径工作区。'
        : session.resume?.available
          ? '原 worktree 与会话记录已保留，可取消归档或直接续接。'
          : session.restart?.available
            ? `原 worktree 已保留，可取消归档或直接${restartLabel}。`
            : '原 worktree 与会话记录已保留，可取消归档查看记录。';
      const archivedPrimary = session.resume?.available
        ? `<button class="btn-ink" type="button" data-session-resume${enabled ? '' : ' disabled'}>接着这次会话</button>`
        : session.restart?.available
          ? `<button class="btn-ink" type="button" data-session-restart${enabled ? '' : ' disabled'}>${restartLabel}</button>`
          : '';
      return `<div class="session-recovery" role="status"><strong>这次会话已归档</strong><span>${archivedNote}</span><div class="session-actions"><button class="btn-line" type="button" data-session-unarchive${enabled ? '' : ' disabled'}>取消归档</button>${archivedPrimary}</div></div>`;
    }
    if (session.state === 'interrupted' && !(session.hibernated && session.resume?.available) && !session.fault?.recoverable) {
      if (session.resume?.available) {
        return `<div class="session-recovery" role="status"><strong>这次会话已中断</strong><span>${esc(session.resume?.reason ?? item.stage.attentionReason ?? item.stage.error ?? (unloaded ? '工作区目录已释放，点「接着这次会话」将自动恢复原路径工作区' : '原 worktree 与会话记录已保留'))}</span><button class="btn-ink" data-session-resume${enabled ? '' : ' disabled'}>接着这次会话</button></div>`;
      }
      if (session.restart?.available) {
        const restartNote = session.restart.kind === 'switch'
          ? '交接尚未建立目标会话，已保留原 worktree 与历史对话；可调整配置后重试交接。'
          : '尚未建立 CLI 会话，已保留原 worktree；可调整配置后重新开始。';
        return `<div class="session-recovery" role="status"><strong>这次会话已中断</strong><span>${restartNote}</span><button class="btn-ink" type="button" data-session-restart${enabled ? '' : ' disabled'}>${restartLabel}</button></div>`;
      }
      return `<div class="session-recovery" role="status"><strong>这次会话已中断</strong><span>${esc(session.restart?.reason ?? session.resume?.reason ?? item.stage.attentionReason ?? item.stage.error ?? '原 worktree 与会话记录已保留')}</span></div>`;
    }
    if (session.state !== 'elsewhere') return '';
    const key = this.terminalKey(item);
    const opened = this.openedTerminals.has(key);
    const terminalLabel = this.openingTerminal === key ? '正在打开终端…' : opened ? '终端已打开'
      : this.pendingTerminalEscapes.has(item.workItem.id) ? '等待核心确认…' : '打开终端';
    const error = this.terminalErrors.get(key);
    return `<div class="session-recovery" role="status"><strong>${item.workItem.archivedAt ? '已归档 · 在别处继续中' : '在别处继续中'}</strong><span>驾驶舱已交出进程；可在原 worktree 的终端里继续：</span><code class="session-handoff-command">${esc(session.handoff?.command ?? resumeCommand)}</code><div class="session-actions">${item.workItem.archivedAt ? `<button class="btn-line" type="button" data-session-unarchive${enabled ? '' : ' disabled'}>取消归档</button>` : ''}${this.terminal.available ? `<button class="btn-line" data-session-terminal${enabled && session.resume?.available && !opened ? '' : ' disabled'}>${terminalLabel}</button>` : ''}${session.resume?.available ? `<button class="btn-ink" data-session-resume${enabled ? '' : ' disabled'}>接回来</button>` : ''}</div>${!session.resume?.available && session.resume?.reason ? `<span>${esc(session.resume.reason)}</span>` : ''}${error ? `<p class="session-interrupted" role="alert">${esc(error)}</p>` : ''}</div>`;
  }

  private async escapeToTerminal(item: CockpitItem, mode: 'now' | 'wait' | 'interrupt', stopActiveDelegations = false): Promise<void> {
    this.escapeOptions = false;
    await this.runGuardedLifecycleAction(item.workItem.id, '交出到终端', async stop => {
      // Retain intent on a lost response: a fresh snapshot will prove whether the core handed off.
      if (this.terminal.available) this.pendingTerminalEscapes.set(item.workItem.id, item.stage.attempts);
      try { await this.client.escapeSession(item.stage.id, item.stage.attempts, mode, stop ? { stopActiveDelegations: true } : undefined); }
      catch (error) {
        const status = (error as { status?: number }).status;
        if (status && status >= 400 && status < 500) this.pendingTerminalEscapes.delete(item.workItem.id);
        throw error;
      }
    }, stopActiveDelegations);
  }

  /** Q16：统一拦截 409 ACTIVE_DELEGATIONS，在输入框上方展示行内确认条支持一键停止子任务后重试 */
  private async runGuardedLifecycleAction(
    workItemId: string,
    actionLabel: string,
    fn: (stopActiveDelegations: boolean) => Promise<void>,
    initialStop = false,
  ): Promise<void> {
    await this.action(async () => {
      try {
        await fn(initialStop);
        if (this.pendingActiveDelegationsGuard?.workItemId === workItemId) {
          this.pendingActiveDelegationsGuard = undefined;
        }
      } catch (error) {
        const err = error as Error & {
          status?: number;
          code?: string;
          activeDelegations?: Array<{ id: string; title: string; targetAgentId: string; status: string }>;
        };
        if (err.status === 409 && err.code === 'ACTIVE_DELEGATIONS' && Array.isArray(err.activeDelegations)) {
          if (this.confirmDialog) this.closeConfirmDialog();
          const applyGuard = () => {
            this.pendingActiveDelegationsGuard = {
              workItemId,
              actionLabel,
              activeDelegations: err.activeDelegations!,
              retry: async () => { await this.runGuardedLifecycleAction(workItemId, actionLabel, fn, true); },
            };
            this.error = '';
            this.render();
          };
          if (this.selected !== workItemId) this.requestSelect(workItemId, { onAfterSelect: applyGuard });
          else applyGuard();
          return;
        }
        throw error;
      }
    });
  }

  private openPendingTerminal(): void {
    if (this.busy || !this.online || this.lifetime.signal.aborted || !this.terminal.available) return;
    for (const [id, attempt] of this.pendingTerminalEscapes) {
      const item = this.data?.items.find(candidate => candidate.workItem.id === id);
      if (!item || item.stage.attempts !== attempt || item.session.state === 'accepted') { this.pendingTerminalEscapes.delete(id); continue; }
      if (item.session.state !== 'elsewhere' || item.stage.status === 'claimed') continue;
      if (item.session.resume?.available) { this.pendingTerminalEscapes.delete(id); void this.openTerminal(item); return; }
    }
  }

  private async openTerminal(item: CockpitItem): Promise<void> {
    if (!this.terminal.available || this.openedTerminals.has(this.terminalKey(item))) return;
    await this.action(async () => {
      // A manual reopen also checks the core again; a stale banner cannot launch a resumed session.
      const data = await this.client.cockpit(this.lifetime.signal, {
        history: 'summary',
        limit: SESSION_ROUNDS_PER_PAGE,
        view: 'sidebar',
        ...(this.selected ? { selectedWorkItemId: this.selected } : {}),
        archivedLimit: this.archivedPageLimit,
      });
      if (this.lifetime.signal.aborted) return;
      const fresh = data.items.find(candidate => candidate.workItem.id === item.workItem.id);
      this.data = data;
      this.syncSkillCatalog(data.engines);
      if (!fresh || this.terminalKey(fresh) !== this.terminalKey(item) || fresh.session.state !== 'elsewhere' || !fresh.session.resume?.available)
        throw new Error(fresh?.session.resume?.reason ?? '会话状态已变化，请刷新后重试');
      const engine = data.agents.find(agent => agent.id === (fresh.stage.agentId ?? fresh.workItem.requestedAgents?.develop))?.engine;
      if (!engine || !['claude-code', 'codex', 'agy'].includes(engine) || !fresh.session.worktree || !fresh.session.sessionId)
        throw new Error('会话缺少终端续接信息，请复制命令手动运行');
      const key = this.terminalKey(fresh);
      this.terminalErrors.delete(key); this.openingTerminal = key; this.render();
      try {
        await this.terminal.open({ engine: engine as TerminalSession['engine'], worktree: fresh.session.worktree, sessionId: fresh.session.sessionId });
        this.openedTerminals.add(key);
      } catch (error) {
        this.terminalErrors.set(key, `未能打开终端：${String((error as Error)?.message ?? error)}。可重试或复制上方命令。`);
      } finally { this.openingTerminal = undefined; }
    });
  }

  private renderContextMeter(item: CockpitItem, target: HTMLElement): void {
    const usage = item.session.contextUsage;
    const ended = isArchivedSession(item);
    const visible = Boolean(usage) || !ended;
    target.hidden = !visible;
    if (!visible) {
      target.innerHTML = '';
      target.dataset.contextKey = '';
      return;
    }
    const display = formatSessionContextUsage(usage);
    const cache = promptCacheLines(usage, item.session.state === 'running', item.session.waitingSince ?? usage?.updatedAt);
    const open = this.contextPopoverOpen;
    const key = JSON.stringify([usage?.usedTokens, usage?.contextWindowTokens, cache.hitLine, cache.stateLine, open]);
    if (target.dataset.contextKey === key) return;
    target.dataset.contextKey = key;
    const radius = 7.5;
    const circumference = 2 * Math.PI * radius;
    const visualRatio = display.hasWindow
      ? (display.ratio > 0 ? Math.max(display.ratio, 0.03) : 0)
      : 0;
    const dashOffset = circumference * (1 - visualRatio);
    target.innerHTML = `<span class="cockpit-context-anchor${open ? ' is-open' : ''}" data-session-context-meter><button type="button" class="cockpit-context-btn${display.high ? ' is-high' : ''}${open ? ' is-open' : ''}" data-context-toggle aria-label="${esc(display.ariaLabel)}" aria-describedby="cockpit-context-tip" aria-expanded="${open ? 'true' : 'false'}"><svg class="cockpit-context-ring" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle class="cockpit-context-track" cx="10" cy="10" r="${radius}" fill="none" stroke-width="2.1"/><circle class="cockpit-context-arc" cx="10" cy="10" r="${radius}" fill="none" stroke-width="2.1" stroke-linecap="round" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 10 10)"/></svg></button><div id="cockpit-context-tip" class="cockpit-context-tip" data-context-tooltip role="tooltip"><div class="cockpit-context-tip-title">${esc(display.title)}</div><div class="cockpit-context-tip-main">${esc(display.mainLine)}</div><div class="cockpit-context-tip-sub${display.hasWindow ? '' : ' is-muted'}">${esc(display.subLine)}</div>${cache.hitLine ? `<div class="cockpit-context-tip-cache" data-context-cache>${esc(cache.hitLine)}</div><div class="cockpit-context-tip-sub is-muted${cache.cold ? ' is-cold' : ''}" data-context-cache-state>${esc(cache.stateLine ?? '')}</div>` : ''}</div></span>`;
  }

  /**
   * 上下文接近上限的轻提示（NX-04）：75% 起在输入框上方给出「压缩上下文」与「带摘要新开会话」，85% 加重。
   * 关掉后同一级别不再出现；已登记换上下文、会话不在本机跑或已结束时不显示。
   */
  private renderContextThreshold(item: CockpitItem, target: HTMLElement): void {
    const session = item.session;
    const threshold = contextThreshold(session.contextUsage);
    const dismissKey = threshold ? `${item.stage.id}:${item.stage.attempts}:${threshold.level}` : '';
    const parkedResumable = Boolean(session.hibernated && session.resume?.available);
    const visible = Boolean(threshold) && !this.dismissedThresholds.has(dismissKey)
      && (item.stage.status === 'claimed' || parkedResumable)
      && !item.workItem.archivedAt
      && !session.pendingSwitch && session.state !== 'elsewhere' && session.state !== 'accepted';
    const running = session.state === 'running';
    const disabled = this.online && !this.busy ? '' : ' disabled';
    const key = JSON.stringify([visible, threshold, running, disabled]);
    if (target.dataset.renderKey === key) return;
    target.dataset.renderKey = key;
    if (!visible || !threshold) { target.innerHTML = ''; return; }
    target.innerHTML = `<div class="context-threshold${threshold.level === 'high' ? ' is-high' : ''}" role="status" data-context-threshold="${threshold.level}"><span class="context-threshold-text">上下文已用 ${threshold.percent}%${threshold.level === 'high' ? '，快到上限了' : ''}</span><span class="context-threshold-actions"><button type="button" class="btn-line" data-context-compact${running ? ' disabled title="这一轮结束后才能压缩"' : disabled}>压缩上下文</button><button type="button" class="btn-line" data-context-fork${disabled}>${running ? '这一轮后带摘要新开' : '带摘要新开会话'}</button><button type="button" class="btn-ghost context-threshold-close" data-context-dismiss="${esc(dismissKey)}" aria-label="不再提示">×</button></span></div>`;
  }

  /** Agent 的显示名；不在驾驶舱的 Agent 列表里时显示 id */
  private agentName(agentId: string): string {
    const found = this.data?.agents.find(agent => agent.id === agentId);
    if (found) return agentDisplayName(found);
    return agentId === 'agy' || agentId === 'local-agy' ? 'Antigravity' : agentId;
  }

  /** 头像：引擎图标套引擎色 */
  private agentAvatar(agentId: string): string {
    const engine = this.data?.agents.find(agent => agent.id === agentId)?.engine;
    return `<span class="session-switch-avatar ${agentEngineClass(engine)}" aria-hidden="true">${agentEngineIcon(engine)}</span>`;
  }

  /** 方案 B 双栏安全三角交接台尺寸与窄窗自适应（与输入框左缘齐平，永不越过顶栏或右侧边界） */
  private fitHandoffPalette(): void {
    const host = this.getSessionRefs()?.handoffPaletteHost ?? this.root.querySelector<HTMLElement>('[data-handoff-palette-host]');
    const palette = host?.querySelector<HTMLElement>('[data-handoff-palette]');
    const pane = host?.closest<HTMLElement>('.session-chat-pane');
    const composer = host?.closest<HTMLElement>('.cockpit-composer');
    if (!palette || !pane || !composer || host?.hidden) return;
    this.observeComposerForPopovers(composer);
    const paneRect = pane.getBoundingClientRect();
    const composerRect = composer.getBoundingClientRect();
    const headBottom = pane.querySelector<HTMLElement>('[data-session-head]')?.getBoundingClientRect().bottom ?? paneRect.top;
    const availH = composerRect.top - headBottom - 14;
    if (composerRect.top > 0 || headBottom > 0) {
      palette.style.maxHeight = `${Math.max(0, Math.round(availH))}px`;
    }
    const availW = paneRect.right > 0 ? paneRect.right - composerRect.left - 8 : 0;
    if (availW > 0) {
      palette.style.maxWidth = `${Math.max(0, Math.round(availW))}px`;
    }
    const measureW = composerRect.width > 0 ? composerRect.width : availW;
    if (measureW > 0) {
      palette.classList.toggle('is-narrow', measureW < 580);
    }
  }

  /** 会话在结构上是否允许交接（不含临时离线 / busy，避免请求在途时误清准备态或关闭交接台） */
  private switchSupported(item: CockpitItem): boolean {
    const session = item.session;
    const activeOrParked = item.stage.status === 'claimed' || Boolean(session.hibernated && session.resume?.available);
    return activeOrParked && !item.workItem.archivedAt
      && session.state !== 'elsewhere' && session.state !== 'accepted';
  }

  /** 会话当前能不能发起交接（本会话交接与另开会话共用；已休眠且可续接的会话同样支持直接交接） */
  private switchAvailable(item: CockpitItem): boolean {
    return this.online && !this.busy && this.switchSupported(item);
  }

  private clearHandoffHoverTimer(): void {
    clearTimeout(this.handoffHoverTimer);
    this.handoffHoverTimer = undefined;
    this.handoffHoveredAgentId = undefined;
  }

  private closeHandoffPalette(restoreFocus = false): void {
    this.clearHandoffHoverTimer();
    this.handoffPointerTrail = [];
    this.handoffSearchQuery = '';
    if (!this.handoffPalette) return;
    if (this.effortDrag?.scope === 'handoff') this.cancelActiveEffortDrag();
    this.handoffPalette = null;
    if (restoreFocus) {
      this.render();
      this.root.querySelector<HTMLButtonElement>('[data-session-switch-toggle]')?.focus();
    }
  }

  private defaultHandoffChoiceFor(item: CockpitItem, mode: HandoffMode, agentId: string): { modelChoice: string; effortChoice?: string } {
    const agents = this.agentsForItem(item);
    const currentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const menu = switchMenu(item.session.rounds, agents, currentId, Boolean(item.session.history?.hasEarlier), item.session.nativeAgents);
    const entry = menu.others.find(candidate => candidate.agent.id === agentId);
    if (mode === 'inplace' && entry?.resumesNative) {
      return { modelChoice: '__native__', effortChoice: undefined };
    }
    return { modelChoice: 'default', effortChoice: undefined };
  }

  private openHandoffPalette(item: CockpitItem, initial?: Partial<ArmedHandoff>): void {
    if (!this.switchAvailable(item) || item.session.pendingSwitch) return;
    const agents = this.agentsForItem(item);
    const currentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const menu = switchMenu(item.session.rounds, agents, currentId, Boolean(item.session.history?.hasEarlier), item.session.nativeAgents);
    const forkEnabled = Boolean(item.session.handoffReady?.available && item.session.handoffReady.round);
    const armed = this.switchTargets.get(item.workItem.id);
    const seed = initial ?? armed;
    const requestedMode: HandoffMode = seed?.mode === 'fork' && forkEnabled ? 'fork' : 'inplace';
    const preferredAgent = seed?.agentId && menu.others.some(entry => entry.agent.id === seed.agentId)
      ? seed.agentId
      : (menu.others[0]?.agent.id ?? '');
    const defaults = preferredAgent ? this.defaultHandoffChoiceFor(item, requestedMode, preferredAgent) : { modelChoice: 'default', effortChoice: undefined };
    const useSeedModel = Boolean(seed && seed.agentId === preferredAgent && (seed.mode === requestedMode || !seed.mode));
    const entry = menu.others.find(candidate => candidate.agent.id === preferredAgent);
    let modelChoice = useSeedModel && seed?.modelChoice ? seed.modelChoice : defaults.modelChoice;
    if (modelChoice === '__native__' && !(requestedMode === 'inplace' && entry?.resumesNative)) {
      modelChoice = 'default';
    }
    const effortChoice = useSeedModel ? seed?.effortChoice : defaults.effortChoice;

    this.clearHandoffHoverTimer();
    this.handoffPointerTrail = [];
    this.modelEffortPopover = null;
    this.permissionPopover = null;
    this.serviceTierPopover = null;
    this.agentPopoverOpen = false;
    this.projectPopoverOpen = false;
    this.composerAddPopover = null;
    this.collabPopoverScope = null;
    this.collabFocusedReviewerSlot = null;
    this.contextPopoverOpen = false;
    this.sessionMoreMenuOpen = false;
    this.sessionOverviewOpen = false;
    this.newCustomModelOpen = false;
    this.headerCustomModel.open = false;
    if (this.railPopover) { this.railPopover = null; this.renderRailState(); }

    this.handoffSearchQuery = '';
    this.handoffPalette = {
      workItemId: item.workItem.id,
      mode: requestedMode,
      agentId: preferredAgent,
      modelChoice,
      ...(effortChoice ? { effortChoice } : {}),
      adaptNotice: '',
      customOpen: false,
      customDraft: '',
      customError: '',
    };
    this.render();
    this.fitHandoffPalette();
    const paletteEl = this.getSessionRefs(item.workItem.id)?.handoffPaletteHost?.querySelector<HTMLElement>('[data-handoff-palette]')
      ?? this.root.querySelector<HTMLElement>('[data-handoff-palette]');
    const initialFocus = paletteEl?.querySelector<HTMLElement>('[data-handoff-model].is-selected:not(:disabled)')
      ?? paletteEl?.querySelector<HTMLElement>('[data-handoff-agent].is-active:not(:disabled)')
      ?? paletteEl?.querySelector<HTMLElement>('[data-handoff-mode].is-active:not(:disabled)');
    initialFocus?.focus({ preventScroll: true });
  }

  private toggleHandoffPalette(): void {
    const item = this.current;
    if (!item || !this.switchAvailable(item) || item.session.pendingSwitch) return;
    if (this.handoffPalette?.workItemId === item.workItem.id) {
      this.closeHandoffPalette(true);
      return;
    }
    this.openHandoffPalette(item);
  }

  private setHandoffPaletteMode(mode: HandoffMode): void {
    const item = this.current;
    const palette = this.handoffPalette;
    if (!item || !palette || palette.workItemId !== item.workItem.id) return;
    const forkEnabled = Boolean(item.session.handoffReady?.available && item.session.handoffReady.round);
    if (mode === 'fork' && !forkEnabled) return;
    if (palette.mode === mode) return;
    this.clearHandoffHoverTimer();
    const defaults = palette.agentId ? this.defaultHandoffChoiceFor(item, mode, palette.agentId) : { modelChoice: 'default', effortChoice: undefined };
    palette.mode = mode;
    palette.modelChoice = defaults.modelChoice;
    palette.effortChoice = defaults.effortChoice;
    palette.adaptNotice = '';
    palette.customOpen = false;
    palette.customDraft = '';
    palette.customError = '';
    this.render();
  }

  private setHandoffPaletteAgent(agentId: string): void {
    const item = this.current;
    const palette = this.handoffPalette;
    if (!item || !palette || palette.workItemId !== item.workItem.id) return;
    if (palette.agentId === agentId) return;
    const agents = this.agentsForItem(item);
    const currentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    if (agentId === currentId || !agents.some(candidate => candidate.id === agentId)) return;
    this.clearHandoffHoverTimer();
    const defaults = this.defaultHandoffChoiceFor(item, palette.mode, agentId);
    palette.agentId = agentId;
    palette.modelChoice = defaults.modelChoice;
    palette.effortChoice = defaults.effortChoice;
    palette.adaptNotice = '';
    palette.customOpen = false;
    palette.customDraft = '';
    palette.customError = '';
    this.render();
  }

  private setHandoffPaletteModel(modelChoice: string): void {
    const item = this.current;
    const palette = this.handoffPalette;
    if (!item || !palette || palette.workItemId !== item.workItem.id || !palette.agentId) return;
    const agent = this.agentsForItem(item).find(candidate => candidate.id === palette.agentId);
    const native = palette.mode === 'inplace' ? item.session.nativeAgents?.[palette.agentId] : undefined;
    const prevChoice = palette.modelChoice;
    palette.modelChoice = modelChoice;
    palette.customOpen = false;
    palette.customDraft = '';
    palette.customError = '';

    if (modelChoice === '__native__') {
      palette.effortChoice = undefined;
      palette.adaptNotice = '';
      this.render();
      return;
    }

    const options = effectiveAgentModels(agent, modelChoice !== 'default' ? modelChoice : undefined);
    const effectiveModel = modelChoice === 'default' ? 'default' : modelChoice;
    const nextMeta = resolveModelEffortMeta(options, effectiveModel, 'default');
    const prevExplicitEffort = palette.effortChoice && palette.effortChoice !== 'default'
      ? palette.effortChoice
      : (prevChoice === '__native__' && native?.effort && native.effort !== 'default' ? native.effort : undefined);
    const hadExplicitUserEffort = Boolean(palette.effortChoice && palette.effortChoice !== 'default');

    if (hadExplicitUserEffort && prevExplicitEffort) {
      const adapted = adaptEffortForModel(prevExplicitEffort, nextMeta.supported, nextMeta.defaultEffort);
      if (adapted.adapted && adapted.from && adapted.to) {
        palette.effortChoice = adapted.requested === 'default' ? undefined : adapted.requested;
        palette.adaptNotice = adapted.to === 'default'
          ? `原 ${adapted.from} 已回落至默认`
          : `原 ${adapted.from} 已就近适配至 ${adapted.to}`;
      } else {
        palette.effortChoice = adapted.requested === 'default' ? undefined : adapted.requested;
        palette.adaptNotice = '';
      }
    } else {
      palette.effortChoice = undefined;
      palette.adaptNotice = '';
    }
    this.render();
  }

  private setHandoffPaletteEffort(level: string): void {
    const item = this.current;
    const palette = this.handoffPalette;
    if (!item || !palette || palette.workItemId !== item.workItem.id || !palette.agentId) return;
    const hadNotice = Boolean(palette.adaptNotice);
    palette.adaptNotice = '';
    palette.effortChoice = level;

    const host = this.getSessionRefs(item.workItem.id)?.handoffPaletteHost ?? this.root.querySelector<HTMLElement>('[data-handoff-palette-host]');
    const track = host?.querySelector<HTMLElement>('[data-effort-track="handoff"]');
    const agent = this.agentsForItem(item).find(candidate => candidate.id === palette.agentId);
    const native = palette.mode === 'inplace' ? item.session.nativeAgents?.[palette.agentId] : undefined;
    const effectiveModel = palette.modelChoice === '__native__' ? (native?.model || 'default') : palette.modelChoice;
    const options = effectiveAgentModels(agent, effectiveModel !== 'default' ? effectiveModel : undefined);
    const meta = resolveModelEffortMeta(options, effectiveModel, level);
    if (track && meta.supported.length > 1 && !hadNotice) {
      const idx = Math.max(0, meta.supported.indexOf(meta.active));
      this.applyEffortVisual(track, meta.supported, idx / (meta.supported.length - 1), idx, false);
      const resetBtn = host?.querySelector<HTMLButtonElement>('[data-handoff-reset]');
      if (resetBtn) resetBtn.disabled = false;
      if (host) delete host.dataset.paletteKey;
      return;
    }
    this.render();
  }

  private resetHandoffPaletteDefaults(): void {
    const item = this.current;
    const palette = this.handoffPalette;
    if (!item || !palette || palette.workItemId !== item.workItem.id || !palette.agentId) return;
    const agents = this.agentsForItem(item);
    const currentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const menu = switchMenu(item.session.rounds, agents, currentId, Boolean(item.session.history?.hasEarlier), item.session.nativeAgents);
    const entry = menu.others.find(candidate => candidate.agent.id === palette.agentId);
    const isNativeInplace = palette.mode === 'inplace' && Boolean(entry?.resumesNative);
    palette.modelChoice = 'default';
    palette.effortChoice = isNativeInplace ? 'default' : undefined;
    palette.adaptNotice = '';
    palette.customOpen = false;
    palette.customDraft = '';
    palette.customError = '';
    this.render();
  }

  private openHandoffCustomModel(): void {
    const item = this.current;
    const palette = this.handoffPalette;
    if (!item || !palette || palette.workItemId !== item.workItem.id) return;
    const agent = this.agentsForItem(item).find(candidate => candidate.id === palette.agentId);
    if (!agent?.allowCustomModel) return;
    const known = effectiveAgentModels(agent).some(opt => opt.value === palette.modelChoice);
    palette.customOpen = true;
    palette.customDraft = !known && palette.modelChoice !== '__native__' && palette.modelChoice !== 'default' ? palette.modelChoice : '';
    palette.customError = '';
    this.render();
    const input = this.root.querySelector<HTMLInputElement>('[data-handoff-custom-input]');
    if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
  }

  private confirmHandoffCustomModel(): void {
    const palette = this.handoffPalette;
    if (!palette) return;
    const input = this.root.querySelector<HTMLInputElement>('[data-handoff-custom-input]');
    const raw = (input ? input.value : palette.customDraft).trim();
    if (!raw) {
      this.cancelHandoffCustomModel();
      return;
    }
    if (!isValidSessionModelDraft(raw)) {
      palette.customDraft = raw;
      palette.customError = '模型名称不能包含空白或控制字符';
      this.render();
      this.root.querySelector<HTMLInputElement>('[data-handoff-custom-input]')?.focus();
      return;
    }
    this.setHandoffPaletteModel(raw);
  }

  private cancelHandoffCustomModel(): void {
    const palette = this.handoffPalette;
    if (!palette || !palette.customOpen) return;
    palette.customOpen = false;
    palette.customDraft = '';
    palette.customError = '';
    this.render();
  }

  private handleHandoffPalettePointerMove(event: MouseEvent): void {
    const palette = this.handoffPalette;
    if (!palette || palette.customOpen) return;
    const host = this.getSessionRefs()?.handoffPaletteHost ?? this.root.querySelector<HTMLElement>('[data-handoff-palette-host]');
    const paletteEl = host?.querySelector<HTMLElement>('[data-handoff-palette]');
    if (!paletteEl || paletteEl.classList.contains('is-narrow')) return;

    this.handoffPointerTrail.push({ x: event.clientX, y: event.clientY });
    if (this.handoffPointerTrail.length > 4) this.handoffPointerTrail.shift();

    const targetEl = event.target as Element | null;
    if (targetEl?.closest('[data-handoff-right]')) {
      this.clearHandoffHoverTimer();
      return;
    }
    const row = targetEl?.closest<HTMLElement>('[data-handoff-agent]');
    if (!row) {
      this.clearHandoffHoverTimer();
      return;
    }
    const nextAgentId = row.dataset.handoffAgent;
    if (!nextAgentId || nextAgentId === palette.agentId) {
      this.clearHandoffHoverTimer();
      return;
    }
    const rightPane = paletteEl.querySelector<HTMLElement>('[data-handoff-right]');
    if (!rightPane) return;
    const rect = rightPane.getBoundingClientRect();
    const prev = this.handoffPointerTrail[0];
    const curr = { x: event.clientX, y: event.clientY };
    const topCorner = { x: rect.left, y: rect.top };
    const botCorner = { x: rect.left, y: rect.bottom };
    const inSafe = Boolean(prev && curr.x > prev.x && pointInSafeTriangle(curr, prev, topCorner, botCorner));
    this.clearHandoffHoverTimer();
    this.handoffHoveredAgentId = nextAgentId;
    this.handoffHoverTimer = setTimeout(() => {
      this.handoffHoverTimer = undefined;
      if (
        this.handoffPalette === palette
        && this.handoffHoveredAgentId === nextAgentId
        && palette.agentId !== nextAgentId
        && !palette.customOpen
      ) {
        this.handoffHoveredAgentId = undefined;
        this.setHandoffPaletteAgent(nextAgentId);
      }
    }, inSafe ? 220 : 100);
  }

  /** 方案 B 双速操作之一：「写交接要求…」关闭浮层并将选好的 Agent/模型/强度挂到输入框确认条 */
  private armHandoffFromPalette(): void {
    const item = this.current;
    const palette = this.handoffPalette;
    if (!item || !palette || palette.workItemId !== item.workItem.id || !palette.agentId) return;
    const ready = item.session.handoffReady;
    const forkEnabled = Boolean(ready?.available && ready.round);
    const mode: HandoffMode = palette.mode === 'fork' && forkEnabled ? 'fork' : 'inplace';
    const armed: ArmedHandoff = {
      mode,
      agentId: palette.agentId,
      modelChoice: palette.modelChoice,
      ...(palette.effortChoice ? { effortChoice: palette.effortChoice } : {}),
      ...(mode === 'fork' ? { attempt: item.stage.attempts, round: ready!.round! } : {}),
    };
    this.switchTargets.set(item.workItem.id, armed);
    if (this.sessionGoalArmed.delete(item.workItem.id)) this.bumpSessionDraftRev(item.workItem.id);
    this.composerAddPopover = null;
    this.closeHandoffPalette(false);
    this.render();
    this.root.querySelector<HTMLElement>('[data-composer-editor="session"]')?.focus();
  }

  /** 方案 B 双速操作之二：「立即交接 / 立即另开会话 / 本轮后交接」直接按当前面板选择与输入框已有草稿提交 */
  private commitHandoffFromPalette(): void {
    const item = this.current;
    const palette = this.handoffPalette;
    if (!item || !palette || palette.workItemId !== item.workItem.id || !palette.agentId || !this.online || this.busy) return;
    const ready = item.session.handoffReady;
    const forkEnabled = Boolean(ready?.available && ready.round);
    if (palette.mode === 'fork') {
      if (!forkEnabled) return;
      this.handoff(palette.agentId, item.stage.attempts, ready!.round!, palette.modelChoice, palette.effortChoice);
      return;
    }
    const scope = item.workItem.id;
    const blocked = this.attachmentBlock(scope);
    if (blocked) { this.error = blocked; this.render(); return; }
    const attachments = this.attachments.ids(scope);
    const form = this.root.querySelector<HTMLFormElement>('[data-session-compose]');
    const replyEditor = form?.querySelector<HTMLElement>('[data-composer-editor="session"]');
    const input = form?.querySelector<HTMLTextAreaElement>('textarea');
    const rawEditorVal = replyEditor ? readComposerValue(replyEditor) : (input?.value ?? '');
    const text = (replyEditor ? ((input && input.value !== rawEditorVal) ? input.value : serializeComposerForSubmit(replyEditor)) : (input?.value ?? '')).trim();
    const armed: ArmedHandoff = {
      mode: 'inplace',
      agentId: palette.agentId,
      modelChoice: palette.modelChoice,
      ...(palette.effortChoice ? { effortChoice: palette.effortChoice } : {}),
    };
    this.submitSwitch(item, armed, text, attachments);
  }

  private captureHandoffFocus(paletteEl: HTMLElement): { attr: string; value?: string } | null {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !paletteEl.contains(active)) return null;
    for (const [attr, prop] of [
      ['data-handoff-model', 'handoffModel'],
      ['data-handoff-agent', 'handoffAgent'],
      ['data-handoff-mode', 'handoffMode'],
      ['data-effort-pick', 'effortPick'],
    ] as const) {
      if (active.hasAttribute(attr)) return { attr, value: active.dataset[prop] };
    }
    for (const attr of ['data-effort-track', 'data-handoff-reset', 'data-handoff-custom-open', 'data-handoff-custom-input', 'data-handoff-arm', 'data-handoff-commit'] as const) {
      if (active.hasAttribute(attr)) return { attr };
    }
    return null;
  }

  private restoreHandoffFocus(paletteEl: HTMLElement, token: { attr: string; value?: string } | null): void {
    if (!token) return;
    const match = token.value !== undefined
      ? [...paletteEl.querySelectorAll<HTMLElement>(`[${token.attr}]`)].find(el => el.getAttribute(token.attr) === token.value && !el.hasAttribute('disabled'))
      : paletteEl.querySelector<HTMLElement>(`[${token.attr}]:not(:disabled)`);
    const fallback = paletteEl.querySelector<HTMLElement>('[data-handoff-model].is-selected:not(:disabled)')
      ?? paletteEl.querySelector<HTMLElement>('[data-handoff-agent].is-active:not(:disabled)')
      ?? paletteEl.querySelector<HTMLElement>('[data-handoff-mode].is-active:not(:disabled)');
    (match ?? fallback)?.focus({ preventScroll: true });
  }

  private computeHandoffPreflightNotice(
    targetAgent: CockpitAgent | undefined,
    mode: HandoffMode,
    sessionGoal: CockpitItem['session']['goal'],
    resumesNative: boolean,
  ): string {
    if (!targetAgent?.capabilities) return '';
    const caps = targetAgent.capabilities;
    const notes: string[] = [];
    if (mode === 'inplace' && !supportsNativeResume(caps)) {
      notes.push('不支持原生续接，将自动注入结构化上下文摘要');
    } else if (mode === 'inplace' && !resumesNative && caps.nativeResume === 'none') {
      notes.push('将自动注入结构化上下文摘要');
    }
    if (caps.images === 'path-fallback') {
      notes.push('图片附件将自动降级为文件路径');
    }
    if (sessionGoal && sessionGoal.status !== 'complete' && !supportsGoalMode(caps)) {
      notes.push('目标模式进度不会自动延续');
    }
    const tier = targetAgent.safetyTier ?? caps.collaboration?.safetyTier;
    if (tier === 'L3-snapshot') {
      notes.push('L3 快照兜底，建议保持逐项询问');
    }
    return notes.join(' · ');
  }

  private buildHandoffPaletteModel(
    item: CockpitItem,
    menu: ReturnType<typeof switchMenu>,
    palette: NonNullable<CockpitApp['handoffPalette']>,
  ): {
    innerHtml: string;
    structureSig: string;
    modelChoice: string;
    isResetDisabled: boolean;
    effortMeta?: ResolvedEffortMeta;
    canEditEffort: boolean;
    adaptNotice: string;
    isCustomUnknown: boolean;
  } {
    const session = item.session;
    const currentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const currentName = currentId ? this.agentName(currentId) : 'Agent';
    const ready = session.handoffReady;
    const forkEnabled = Boolean(ready?.available && ready.round);
    const running = session.state === 'running';
    const disabled = !this.online || this.busy;

    const editor = this.getSessionRefs(item.workItem.id)?.replyEditor ?? this.root.querySelector<HTMLElement>('[data-composer-editor="session"]');
    const mirror = this.getSessionRefs(item.workItem.id)?.input ?? this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea');
    const draftNote = `${editor ? readComposerValue(editor) : ''}${mirror?.value ?? ''}`.trim();

    const searchQ = this.handoffSearchQuery.trim().toLowerCase();
    const filteredOthers = searchQ
      ? menu.others.filter(entry => `${entry.agent.name} ${entry.agent.displayName ?? ''} ${entry.agent.engine} ${entry.agent.id}`.toLowerCase().includes(searchQ))
      : menu.others;

    const renderAgentRow = (entry: (typeof menu.others)[number]) => {
      const active = entry.agent.id === palette.agentId;
      const options = effectiveAgentModels(entry.agent, entry.native?.model);
      const defaultSub = this.resolveDefaultModelSub(options, undefined, entry.agent.defaultModel);
      const sub = palette.mode === 'fork'
        ? (ready?.round ? `独立快照 · 第 ${ready.round} 轮` : '独立快照')
        : entry.resumesNative
          ? (entry.native?.lastRound !== undefined
            ? (entry.native.model ? `接回第 ${entry.native.lastRound} 轮 · ${shortModelLabel(options, entry.native.model, entry.native.model)}` : `接回第 ${entry.native.lastRound} 轮`)
            : (entry.native?.model ? `接回原会话 · ${shortModelLabel(options, entry.native.model, entry.native.model)}` : '接回原会话'))
          : (defaultSub ? `新接手 · 默认 ${defaultSub}` : '新接手');
      return `<button type="button" class="handoff-agent-row${active ? ' is-active' : ''}" role="option" aria-selected="${active ? 'true' : 'false'}" data-handoff-agent="${esc(entry.agent.id)}">
        ${this.agentAvatar(entry.agent.id)}
        <span class="handoff-agent-name">${esc(this.agentName(entry.agent.id))}</span>
        <span class="handoff-agent-chev" aria-hidden="true">${HANDOFF_ICONS.chevRight}</span>
        <span class="handoff-agent-sub">${esc(sub)}</span>
      </button>`;
    };

    const participated = filteredOthers.filter(e => e.resumesNative);
    const otherEnabled = filteredOthers.filter(e => !e.resumesNative);
    let agentRows: string;
    if (!menu.others.length) {
      agentRows = '<p class="setup-note handoff-empty-note">还没有其他已接入的 Agent。</p>';
    } else if (!filteredOthers.length) {
      agentRows = '<p class="setup-note handoff-empty-note">没有匹配的目标 Agent。</p>';
    } else if (participated.length && otherEnabled.length) {
      agentRows = `<div class="handoff-group-label">曾参与本会话</div>${participated.map(renderAgentRow).join('')}<div class="handoff-group-label">其他已启用</div>${otherEnabled.map(renderAgentRow).join('')}`;
    } else {
      agentRows = filteredOthers.map(renderAgentRow).join('');
    }

    const leftFoot = running
      ? `${HANDOFF_ICONS.clock}<span>本轮结束后自动交接</span>`
      : palette.mode === 'fork'
        ? '<span>不改动当前会话</span>'
        : '<span>沿用当前权限档位</span>';

    const targetEntry = menu.others.find(entry => entry.agent.id === palette.agentId);
    let rightPaneHtml: string;
    let isResetDisabled = true;
    let effortMeta: ResolvedEffortMeta | undefined;
    let isCustomUnknown = false;
    const renderedModelValues: string[] = [];

    if (!targetEntry) {
      rightPaneHtml = `<div class="handoff-palette-right is-empty" data-handoff-right><p class="setup-note">先在设置里接入其他 Agent，即可在交接时自由切换模型与推理强度。</p></div>`;
    } else {
      const targetAgent = targetEntry.agent;
      const isNativeInplace = palette.mode === 'inplace' && targetEntry.resumesNative;
      const native = isNativeInplace ? targetEntry.native : undefined;
      const extraModel = palette.modelChoice !== '__native__' && palette.modelChoice !== 'default'
        ? palette.modelChoice
        : native?.model;
      const options = effectiveAgentModels(targetAgent, extraModel);
      const defaultOption = options.find(opt => opt.value === 'default');
      const defaultSub = this.resolveDefaultModelSub(options, undefined, targetAgent.defaultModel);

      const effectiveModelForMeta = palette.modelChoice === '__native__'
        ? (native?.model || 'default')
        : palette.modelChoice;
      const effectiveEffortForMeta = palette.effortChoice !== undefined
        ? palette.effortChoice
        : (palette.modelChoice === '__native__' && native?.effort ? native.effort : 'default');
      effortMeta = resolveModelEffortMeta(options, effectiveModelForMeta, effectiveEffortForMeta);
      isCustomUnknown = effectiveModelForMeta !== 'default'
        && !(targetAgent.models ?? []).some(opt => opt.value === effectiveModelForMeta);

      isResetDisabled = disabled || (isNativeInplace
        ? ((palette.modelChoice === 'default' && (palette.effortChoice === undefined || palette.effortChoice === 'default'))
          || (palette.modelChoice === '__native__' && palette.effortChoice === undefined && !native?.model && (!native?.effort || native.effort === 'default')))
        : (palette.modelChoice === 'default' && (!palette.effortChoice || palette.effortChoice === 'default')));

      const rows: string[] = [];
      if (isNativeInplace) {
        const nativeModelOpt = native?.model ? options.find(opt => opt.value === native.model) : defaultOption;
        const nativeSub = native?.model || defaultSub || '原会话模型';
        const active = palette.modelChoice === '__native__';
        renderedModelValues.push('__native__');
        rows.push(`<button type="button" class="handoff-model-row${active ? ' is-selected' : ''}" role="option" aria-selected="${active ? 'true' : 'false'}" data-handoff-model="__native__">
          <span class="handoff-model-row-left"><span class="handoff-model-name">沿用上次</span><span class="handoff-model-hint">${esc(nativeSub)}</span></span>
          <span class="handoff-model-row-right">${this.renderModelRowCapabilityHtml(nativeModelOpt, targetAgent.engine)}${active ? `<span class="cockpit-picker-check">${RAIL_ICONS.check}</span>` : ''}</span>
        </button>`);
      }

      if (!isNativeInplace || native?.model) {
        const active = palette.modelChoice === 'default';
        renderedModelValues.push('default');
        rows.push(`<button type="button" class="handoff-model-row${active ? ' is-selected' : ''}" role="option" aria-selected="${active ? 'true' : 'false'}" data-handoff-model="default">
          <span class="handoff-model-row-left"><span class="handoff-model-name">默认</span>${defaultSub ? `<span class="handoff-model-hint">${esc(defaultSub)}</span>` : ''}</span>
          <span class="handoff-model-row-right">${this.renderModelRowCapabilityHtml(defaultOption, targetAgent.engine)}${active ? `<span class="cockpit-picker-check">${RAIL_ICONS.check}</span>` : ''}</span>
        </button>`);
      }

      const catalogModels = options.filter(opt => opt.value !== 'default' && (!isNativeInplace || opt.value !== native?.model));
      const knownInCatalog = new Set<string>(['__native__', 'default', ...catalogModels.map(o => o.value)]);
      for (const opt of catalogModels) {
        const active = palette.modelChoice === opt.value;
        const isUserCustom = !(targetAgent.models ?? []).some(base => base.value === opt.value);
        renderedModelValues.push(opt.value);
        rows.push(`<button type="button" class="handoff-model-row${active ? ' is-selected' : ''}" role="option" aria-selected="${active ? 'true' : 'false'}" data-handoff-model="${esc(opt.value)}">
          <span class="handoff-model-row-left"><span class="handoff-model-name">${esc(opt.label)}</span>${isUserCustom ? '<span class="handoff-model-hint">自定义</span>' : ''}</span>
          <span class="handoff-model-row-right">${this.renderModelRowCapabilityHtml(opt, targetAgent.engine)}${active ? `<span class="cockpit-picker-check">${RAIL_ICONS.check}</span>` : ''}</span>
        </button>`);
      }
      if (!knownInCatalog.has(palette.modelChoice)) {
        renderedModelValues.push(palette.modelChoice);
        rows.push(`<button type="button" class="handoff-model-row is-selected" role="option" aria-selected="true" data-handoff-model="${esc(palette.modelChoice)}">
          <span class="handoff-model-row-left"><span class="handoff-model-name">${esc(palette.modelChoice)}</span><span class="handoff-model-hint">自定义</span></span>
          <span class="handoff-model-row-right"><span class="cockpit-picker-check">${RAIL_ICONS.check}</span></span>
        </button>`);
      }

      const customFoot = targetAgent.allowCustomModel
        ? `<div class="handoff-custom-wrap">${palette.customOpen
            ? `<div class="handoff-custom-row"><input type="text" data-handoff-custom-input aria-label="自定义交接模型" value="${esc(palette.customDraft)}" placeholder="输入模型 ID（如 opus / gpt-5.4）" maxlength="160"${disabled ? ' disabled' : ''}><button type="button" data-handoff-custom-confirm aria-label="确认模型"${disabled ? ' disabled' : ''}>${RAIL_ICONS.check}</button><button type="button" data-handoff-custom-cancel aria-label="取消自定义">✕</button></div>${palette.customError ? `<div class="cockpit-effort-error" data-handoff-custom-error role="alert">${esc(palette.customError)}</div>` : ''}`
            : `<button type="button" class="handoff-custom-trigger" data-handoff-custom-open${disabled ? ' disabled' : ''}>+ 自定义模型…</button>`
          }</div>`
        : '';

      const caliperHtml = `<div class="cockpit-me-caliper-section handoff-caliper has-models" data-effort-popover="handoff">${this.renderCaliperSectionHtml({
        scope: 'handoff',
        effortMeta,
        canEditEffort: !disabled,
        fallbackNotice: palette.adaptNotice || undefined,
        fixedLabel: isCustomUnknown ? '沿用模型默认' : '固定推理',
      })}</div>`;

      const rightTag = palette.mode === 'fork'
        ? (ready?.round ? `· 独立快照 · 第 ${ready.round} 轮` : '· 独立快照')
        : isNativeInplace
          ? (native?.lastRound !== undefined ? `· 接回第 ${native.lastRound} 轮` : '· 接回原会话')
          : '· 新接手';
      const primaryLabel = palette.mode === 'fork'
        ? (draftNote ? '带说明另开会话' : '立即另开会话')
        : running
          ? '本轮后交接'
          : (draftNote ? '带说明交接' : '立即交接');
      const primaryIcon = palette.mode === 'fork' ? HANDOFF_ICONS.fork : running ? HANDOFF_ICONS.clock : HANDOFF_ICONS.handoff;
      const commitDisabled = disabled || (palette.mode === 'fork' && !forkEnabled);
      const preflightNotice = this.computeHandoffPreflightNotice(targetAgent, palette.mode, session.goal, isNativeInplace);
      const preflightHtml = preflightNotice
        ? `<div class="handoff-preflight-notice" data-handoff-preflight-notice role="status">${esc(preflightNotice)}</div>`
        : '';

      rightPaneHtml = `<div class="handoff-palette-right" data-handoff-right>
        <div class="handoff-right-head">
          <span class="handoff-right-agent">${this.agentAvatar(targetAgent.id)}<span>${esc(this.agentName(targetAgent.id))}</span><span class="handoff-right-tag">${esc(rightTag)}</span></span>
          <button type="button" class="handoff-reset-btn" data-handoff-reset${isResetDisabled ? ' disabled' : ''}>恢复默认</button>
        </div>
        ${preflightHtml}
        <div class="handoff-models-list" role="listbox" aria-label="选择目标模型">${rows.join('')}</div>
        ${customFoot}
        ${caliperHtml}
        <div class="handoff-footer">
          <button type="button" class="handoff-btn-secondary" data-handoff-arm${commitDisabled ? ' disabled' : ''}>写交接要求…</button>
          <button type="button" class="handoff-btn-primary" data-handoff-commit${commitDisabled ? ' disabled' : ''}>${primaryIcon}<span>${esc(primaryLabel)}</span></button>
        </div>
      </div>`;
    }

    const forkTitle = forkEnabled
      ? `新开独立 worktree 会话（基于第 ${ready!.round} 轮快照）`
      : (ready?.reason ?? '当前没有可转交的完整快照');

    const currentRoundTag = menu.current?.detail?.replace(/^正在做\s*·\s*/, '') ?? '';
    const handoffSearchHtml = menu.others.length > 3
      ? `<div class="handoff-search-wrap"><input type="search" class="handoff-search-input" data-handoff-search value="${esc(this.handoffSearchQuery)}" placeholder="搜索目标 Agent…" aria-label="搜索目标 Agent"></div>`
      : '';
    const innerHtml = `<div class="handoff-palette-left" data-handoff-left>
        <div class="handoff-mode-seg" role="radiogroup" aria-label="交接方式">
          <button type="button" class="handoff-mode-btn${palette.mode === 'inplace' ? ' is-active' : ''}" role="radio" aria-checked="${palette.mode === 'inplace' ? 'true' : 'false'}" data-handoff-mode="inplace">本会话</button>
          <button type="button" class="handoff-mode-btn${palette.mode === 'fork' ? ' is-active' : ''}" role="radio" aria-checked="${palette.mode === 'fork' ? 'true' : 'false'}" data-handoff-mode="fork" title="${esc(forkTitle)}"${forkEnabled ? '' : ' disabled'}>另开会话</button>
        </div>
        ${handoffSearchHtml}
        <div class="handoff-palette-source"><span class="handoff-source-label">当前 ·</span>${currentId ? this.agentAvatar(currentId) : ''}<span class="handoff-source-name">${esc(currentName)}</span>${currentRoundTag && currentRoundTag !== '正在做' ? `<span class="handoff-source-detail">${esc(currentRoundTag)}</span>` : ''}</div>
        <div class="handoff-palette-agents" role="listbox" aria-label="目标 Agent">${agentRows}</div>
        ${!forkEnabled && ready?.reason ? `<div class="handoff-fork-reason" data-handoff-fork-reason>${esc(ready.reason)}</div>` : ''}
        <div class="handoff-palette-left-foot">${leftFoot}</div>
      </div>
      ${rightPaneHtml}`;

    const structureSig = JSON.stringify([
      item.workItem.id, item.stage.attempts, session.state, currentId,
      palette.mode, palette.agentId, palette.customOpen, palette.customError,
      this.handoffSearchQuery, renderedModelValues, menu, ready, this.online, this.busy, Boolean(draftNote),
    ]);

    return {
      innerHtml,
      structureSig,
      modelChoice: palette.modelChoice,
      isResetDisabled,
      effortMeta,
      canEditEffort: !disabled,
      adaptNotice: palette.adaptNotice,
      isCustomUnknown,
    };
  }

  private patchHandoffPaletteModelsInPlace(
    paletteEl: HTMLElement,
    model: ReturnType<CockpitApp['buildHandoffPaletteModel']>,
  ): boolean {
    const rows = [...paletteEl.querySelectorAll<HTMLButtonElement>('[data-handoff-model]')];
    if (!rows.some(btn => btn.dataset.handoffModel === model.modelChoice)) return false;
    for (const btn of rows) {
      const selected = btn.dataset.handoffModel === model.modelChoice;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      const right = btn.querySelector<HTMLElement>('.handoff-model-row-right');
      const existingCheck = right?.querySelector<HTMLElement>('.cockpit-picker-check');
      if (selected && !existingCheck && right) {
        right.insertAdjacentHTML('beforeend', `<span class="cockpit-picker-check">${RAIL_ICONS.check}</span>`);
      } else if (!selected && existingCheck) {
        existingCheck.remove();
      }
    }
    const resetBtn = paletteEl.querySelector<HTMLButtonElement>('[data-handoff-reset]');
    if (resetBtn) {
      const resetHadFocus = document.activeElement === resetBtn;
      resetBtn.disabled = model.isResetDisabled;
      if (resetHadFocus && model.isResetDisabled) {
        paletteEl.querySelector<HTMLElement>('[data-handoff-model].is-selected:not(:disabled)')?.focus({ preventScroll: true });
      }
    }

    const caliperSection = paletteEl.querySelector<HTMLElement>('[data-effort-popover="handoff"]');
    if (caliperSection && model.effortMeta) {
      const liveTrack = caliperSection.querySelector<HTMLElement>('[data-effort-track="handoff"]');
      const levels = model.effortMeta.supported;
      const canPatchTrack = Boolean(
        liveTrack
        && levels.length > 1
        && liveTrack.dataset.effortLevels === levels.join(',')
        && liveTrack.dataset.effortDisabled === String(!model.canEditEffort),
      );
      if (canPatchTrack && liveTrack) {
        const idx = Math.max(0, levels.indexOf(model.effortMeta.active));
        this.applyEffortVisual(liveTrack, levels, idx / (levels.length - 1), idx, model.effortMeta.isDefault);
        const whisperEl = caliperSection.querySelector<HTMLElement>('[data-effort-whisper]');
        if (model.adaptNotice) {
          if (whisperEl) {
            const textSpan = whisperEl.querySelector<HTMLElement>('span:last-child');
            if (textSpan) textSpan.textContent = model.adaptNotice;
          } else {
            caliperSection.insertAdjacentHTML('beforeend', `<div class="cockpit-me-whisper" data-effort-whisper><span class="cockpit-me-whisper-dot" aria-hidden="true"></span><span>${esc(model.adaptNotice)}</span></div>`);
          }
        } else if (whisperEl) {
          whisperEl.remove();
        }
      } else {
        const focusToken = this.captureHandoffFocus(caliperSection);
        caliperSection.innerHTML = this.renderCaliperSectionHtml({
          scope: 'handoff',
          effortMeta: model.effortMeta,
          canEditEffort: model.canEditEffort,
          fallbackNotice: model.adaptNotice || undefined,
          fixedLabel: model.isCustomUnknown ? '沿用模型默认' : '固定推理',
        });
        this.restoreHandoffFocus(paletteEl, focusToken);
      }
    }
    return true;
  }

  /**
   * 输入框左侧的交接入口「(头像) Claude 在做 │ ⇄ 交接」、方案 B 双栏安全三角交接台与顶部交接确认条。
   */
  private renderSwitch(item: CockpitItem, target: HTMLElement, strip: HTMLElement, paletteHost?: HTMLElement | null): void {
    const session = item.session;
    const currentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const agents = this.agentsForItem(item);
    const supported = this.switchSupported(item);
    const available = this.switchAvailable(item);
    const queued = session.pendingSwitch;
    const ready = session.handoffReady;
    const forkEnabled = Boolean(ready?.available && ready.round);
    const menu = switchMenu(session.rounds, agents, currentId, Boolean(session.history?.hasEarlier), session.nativeAgents);

    if (!supported) {
      this.switchTargets.delete(item.workItem.id);
      if (this.handoffPalette?.workItemId === item.workItem.id) this.closeHandoffPalette(false);
    } else if (queued && this.handoffPalette?.workItemId === item.workItem.id) {
      this.closeHandoffPalette(false);
    }

    let armed = supported && !queued ? this.switchTargets.get(item.workItem.id) : undefined;
    if (armed && !menu.others.some(entry => entry.agent.id === armed!.agentId)) {
      this.switchTargets.delete(item.workItem.id);
      armed = undefined;
    } else if (armed?.mode === 'fork' && !forkEnabled) {
      this.switchTargets.delete(item.workItem.id);
      armed = undefined;
    }

    const activePalette = supported && !queued && this.handoffPalette?.workItemId === item.workItem.id ? this.handoffPalette : null;
    if (activePalette) {
      if (activePalette.mode === 'fork' && !forkEnabled) {
        activePalette.mode = 'inplace';
        const defaults = activePalette.agentId ? this.defaultHandoffChoiceFor(item, 'inplace', activePalette.agentId) : { modelChoice: 'default', effortChoice: undefined };
        activePalette.modelChoice = defaults.modelChoice;
        activePalette.effortChoice = defaults.effortChoice;
      }
      if (activePalette.agentId && !menu.others.some(entry => entry.agent.id === activePalette.agentId)) {
        const fallback = menu.others[0]?.agent.id ?? '';
        const defaults = fallback ? this.defaultHandoffChoiceFor(item, activePalette.mode, fallback) : { modelChoice: 'default', effortChoice: undefined };
        activePalette.agentId = fallback;
        activePalette.modelChoice = defaults.modelChoice;
        activePalette.effortChoice = defaults.effortChoice;
      }
    }

    const paletteOpen = Boolean(activePalette);
    const chipKey = JSON.stringify([item.workItem.id, item.stage.attempts, currentId, armed, queued, available, paletteOpen, this.busy]);
    if (target.dataset.switchKey !== chipKey) {
      target.dataset.switchKey = chipKey;
      const currentName = currentId ? this.agentName(currentId) : 'Agent';
      const avatar = currentId ? this.agentAvatar(currentId) : '';
      const chipLabel = queued?.fresh ? `${avatar}<span class="session-switch-who">${esc(currentName)}</span><span class="session-switch-action">这一轮后换新上下文</span>`
        : queued ? `${avatar}<span class="session-switch-who">${esc(currentName)}</span><span class="session-switch-arrow" aria-hidden="true">→</span>${this.agentAvatar(queued.agentId)}<span class="session-switch-who">${esc(this.agentName(queued.agentId))}</span><span class="session-switch-action">这一轮后接手</span>`
        : armed ? `${avatar}<span class="session-switch-who">${esc(currentName)}</span><span class="session-switch-arrow" aria-hidden="true">→</span>${this.agentAvatar(armed.agentId)}<span class="session-switch-who">${esc(this.agentName(armed.agentId))}</span><span class="session-switch-action">${armed.mode === 'fork' ? '另开会话' : '接手'}</span>`
        : `${avatar}<span class="session-switch-who">${esc(currentName)} 在做</span>${available ? '<span class="session-switch-sep" aria-hidden="true"></span><span class="session-switch-action">⇄ 交接</span>' : ''}`;
      if (!supported || queued) {
        target.innerHTML = `<span class="session-switch-chip is-static" aria-label="${esc(queued?.fresh ? '这一轮结束后带摘要新开会话' : queued ? `这一轮结束后交给 ${this.agentName(queued.agentId)}` : `${currentName} 在做`)}">${chipLabel}</span>`;
      } else {
        const existingToggle = target.querySelector<HTMLButtonElement>('[data-session-switch-toggle]');
        if (existingToggle) {
          existingToggle.className = `session-switch-chip${paletteOpen ? ' is-open' : ''}${armed ? ' is-armed' : ''}`;
          existingToggle.setAttribute('aria-expanded', paletteOpen ? 'true' : 'false');
          existingToggle.setAttribute('aria-label', `交接：${currentName} 在做`);
          existingToggle.disabled = !available;
          existingToggle.innerHTML = chipLabel;
        } else {
          target.innerHTML = `<div class="session-switch"><button type="button" class="session-switch-chip${paletteOpen ? ' is-open' : ''}${armed ? ' is-armed' : ''}" data-session-switch-toggle aria-haspopup="dialog" aria-expanded="${paletteOpen ? 'true' : 'false'}" aria-label="交接：${esc(currentName)} 在做"${!available ? ' disabled' : ''}>${chipLabel}</button></div>`;
        }
      }
    }

    const composerEl = strip.closest<HTMLElement>('.cockpit-composer');
    if (composerEl) {
      composerEl.classList.toggle('is-handoff-open', paletteOpen);
      composerEl.classList.toggle('is-handoff-armed', Boolean(armed));
    }

    if (paletteHost) {
      if (!activePalette) {
        if (!paletteHost.hidden || paletteHost.innerHTML) {
          paletteHost.hidden = true;
          paletteHost.innerHTML = '';
          delete paletteHost.dataset.paletteKey;
          delete paletteHost.dataset.paletteAgent;
        }
      } else if (this.effortDrag?.scope !== 'handoff') {
        const paletteKey = JSON.stringify([
          item.workItem.id, item.stage.attempts, session.state, currentId,
          activePalette.mode, activePalette.agentId, activePalette.modelChoice, activePalette.effortChoice ?? '',
          activePalette.adaptNotice, activePalette.customOpen, activePalette.customError,
          menu, ready, this.online, this.busy,
          this.composerHasContent(),
        ]);
        paletteHost.hidden = false;
        if (paletteHost.dataset.paletteKey !== paletteKey) {
          const prevAgent = paletteHost.dataset.paletteAgent;
          const existingPalette = paletteHost.querySelector<HTMLElement>('[data-handoff-palette]');
          const prevScrollTop = existingPalette?.querySelector<HTMLElement>('.handoff-models-list')?.scrollTop ?? 0;
          const model = this.buildHandoffPaletteModel(item, menu, activePalette);
          paletteHost.dataset.paletteKey = paletteKey;
          paletteHost.dataset.paletteAgent = activePalette.agentId;
          if (existingPalette && existingPalette.dataset.structureSig === model.structureSig && this.patchHandoffPaletteModelsInPlace(existingPalette, model)) {
            // 仅切换模型 / 强度时原地补丁：零销毁模型按钮 DOM、不丢焦点、不重播入场动画
          } else if (existingPalette) {
            // 切换 Agent / 模式 / 自定义框时保留外层 .handoff-palette 壳，避免重播入场动画并按稳定标识恢复焦点
            const focusToken = this.captureHandoffFocus(existingPalette);
            existingPalette.dataset.structureSig = model.structureSig;
            existingPalette.innerHTML = model.innerHtml;
            const listEl = existingPalette.querySelector<HTMLElement>('.handoff-models-list');
            if (listEl && prevAgent === activePalette.agentId && prevScrollTop > 0) {
              listEl.scrollTop = prevScrollTop;
            }
            this.fitHandoffPalette();
            this.restoreHandoffFocus(existingPalette, focusToken);
          } else {
            paletteHost.innerHTML = `<div class="handoff-palette" data-handoff-palette role="dialog" aria-label="交接与模型配置" data-structure-sig="${esc(model.structureSig)}">${model.innerHtml}</div>`;
            this.fitHandoffPalette();
          }
        }
      }
    }

    const armedEntry = armed ? menu.others.find(entry => entry.agent.id === armed.agentId) : undefined;
    const stripKey = JSON.stringify([armed, queued, armedEntry?.resumesNative, armedEntry?.native, session.state, this.busy, this.online]);
    if (strip.dataset.stripKey !== stripKey) {
      strip.dataset.stripKey = stripKey;
      strip.hidden = !armed && !queued;
      const disabled = this.busy || !this.online ? ' disabled' : '';
      if (queued) {
        const queuedSpecParts = [
          queued.model && queued.model !== 'default' ? queued.model : undefined,
          queued.effort && queued.effort !== 'default' ? queued.effort : undefined,
        ].filter((v): v is string => Boolean(v));
        const queuedSpecHtml = queuedSpecParts.length ? ` <code class="composer-switch-spec">${esc(queuedSpecParts.join(' · '))}</code>` : '';
        // 交接暂缓（worktree 里有没做完的 git 操作）时写明原因：处理好后核心自动交接，也可以取消
        strip.innerHTML = `<span class="composer-switch-icon" aria-hidden="true">⇄</span><span>${queued.blocked
          ? `交给 <strong>${esc(this.agentName(queued.agentId))}</strong>${queuedSpecHtml} 的交接暂缓：${esc(queued.blocked)}`
          : queued.fresh ? `这一轮结束后带摘要新开会话，<strong>${esc(this.agentName(queued.agentId))}</strong>${queuedSpecHtml} 换干净的上下文接着做`
          : `这一轮结束后交给 <strong>${esc(this.agentName(queued.agentId))}</strong>${queuedSpecHtml} 接着做${queued.note ? `：${esc(queued.note)}` : ''}`}</span><button class="btn-ghost" type="button" data-session-switch-dequeue${disabled}>${queued.fresh ? '取消' : '取消交接'}</button>`;
      } else if (armed && armedEntry) {
        const targetAgent = armedEntry.agent;
        const native = armed.mode === 'inplace' ? armedEntry.native : undefined;
        const options = effectiveAgentModels(targetAgent, armed.modelChoice !== '__native__' ? armed.modelChoice : native?.model);
        const spec = formatHandoffSelectionSpec({
          options,
          modelChoice: armed.modelChoice,
          effortChoice: armed.effortChoice,
          native,
          agentDefaultModel: targetAgent.defaultModel,
        });
        const prefix = armed.mode === 'fork'
          ? '另开会话交给'
          : session.state === 'running'
            ? '本轮后交给'
            : '交给';
        const contextNote = armed.mode === 'fork'
          ? `独立快照${armed.round ? ` · 第 ${armed.round} 轮` : ''}`
          : armedEntry.resumesNative
            ? '接回它原来的会话 · 沿用当前权限档位'
            : '带上这段对话开新会话 · 沿用当前权限档位';
        strip.innerHTML = `${this.agentAvatar(armed.agentId)}<span class="composer-switch-summary">${prefix} <strong>${esc(this.agentName(armed.agentId))}</strong>${spec ? ` <code class="composer-switch-spec">${esc(spec)}</code>` : ''} <span class="composer-switch-meta">· ${esc(contextNote)}</span></span><span class="composer-switch-actions"><button class="btn-ghost" type="button" data-session-switch-edit${disabled}>改模型</button><button class="btn-ghost" type="button" data-session-switch-cancel aria-keyshortcuts="Escape" title="取消（Esc）">取消</button></span>`;
      } else {
        strip.innerHTML = '';
      }
    }
    // 准备交接时模型与权限按钮属于当前 Agent，先收起，免得误以为是给目标 Agent 选
    const controls = this.getSessionRefs(item.workItem.id)?.composeControls ?? this.root.querySelector<HTMLElement>('[data-session-compose-controls]');
    if (controls) controls.hidden = Boolean(armed || queued);
  }

  /** 输入框里有没有要发出的内容（文字或已上传的附件） */
  private composerHasContent(): boolean {
    // 编辑器与它的隐藏 textarea 平时同步；提交时两者都认，这里也一样（textarea 可能被程序直接赋值）
    const refs = this.getSessionRefs();
    const editor = refs ? refs.replyEditor : this.root.querySelector<HTMLElement>('[data-composer-editor="session"]');
    const mirror = refs ? refs.input : this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea');
    const text = `${editor ? readComposerValue(editor) : ''}${mirror?.value ?? ''}`;
    return Boolean(text.trim()) || Boolean(this.selected && this.attachments.ids(this.selected).length);
  }

  /** 圆形按钮按会话状态、输入框内容与交接状态换图标与动作（输入时也会调用） */
  private syncPrimaryButton(): void {
    const button = this.getSessionRefs()?.primaryBtn ?? this.root.querySelector<HTMLButtonElement>('[data-session-primary]');
    const item = this.current;
    if (!button || !item) return;
    const armed = this.switchTargets.get(item.workItem.id);
    const queued = item.session.pendingSwitch;
    const goalArmed = !armed && !queued && this.isSessionGoalArmed(item);
    const state = composerButton({
      state: item.session.state,
      hasContent: this.composerHasContent(),
      canInterrupt: item.stage.status === 'claimed',
      ...(armed ? { target: this.agentName(armed.agentId), fork: armed.mode === 'fork' } : {}),
      ...(queued ? { queuedTarget: this.agentName(queued.agentId) } : {}),
      ...(goalArmed ? { goalArmed: true } : {}),
    });
    if (button.dataset.mode !== state.mode) { button.dataset.mode = state.mode; button.innerHTML = ROUND_BUTTON_ICONS[state.mode]; }
    button.type = state.type;
    button.title = state.title;
    button.setAttribute('aria-label', state.ariaLabel);
    button.disabled = button.dataset.replyDisabled === 'true' || state.mode === 'idle';
  }

  private disarmSwitch(): boolean {
    if (!this.selected || !this.switchTargets.delete(this.selected)) return false;
    this.render();
    return true;
  }

  /** 发出本会话交接：输入框内容作为交接要求，附件随目标 Agent 的第一条输入送达；网络失败重试沿用同一 requestId */
  private submitSwitch(item: CockpitItem, armed: ArmedHandoff, note: string, attachments: string[]): void {
    const agents = this.agentsForItem(item);
    const currentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const menu = switchMenu(item.session.rounds, agents, currentId, Boolean(item.session.history?.hasEarlier), item.session.nativeAgents);
    const entry = menu.others.find(candidate => candidate.agent.id === armed.agentId);
    const { model, effort } = resolveHandoffPayloadModelEffort({
      mode: 'inplace',
      resumesNative: Boolean(entry?.resumesNative),
      modelChoice: armed.modelChoice,
      effortChoice: armed.effortChoice,
    });
    const scope = item.workItem.id;
    const submittedRev = this.sessionDraftRev.get(scope) ?? 0;
    const key = JSON.stringify([item.stage.id, item.stage.attempts, armed.agentId, model ?? '', effort ?? '', note, attachments]);
    if (this.switchRequest?.key !== key) this.switchRequest = { key, requestId: globalThis.crypto.randomUUID() };
    const requestId = this.switchRequest.requestId;
    void this.runGuardedLifecycleAction(scope, '切换 Agent', async stop => {
      await this.client.switchSession(
        item.stage.id,
        item.stage.attempts,
        {
          requestId,
          agentId: armed.agentId,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(note ? { note } : {}),
          ...(attachments.length ? { attachments } : {}),
        },
        stop ? { stopActiveDelegations: true } : undefined,
      );
      this.switchRequest = undefined;
      this.switchTargets.delete(scope);
      if (this.handoffPalette?.workItemId === scope) this.closeHandoffPalette(false);
      const sameRev = (this.sessionDraftRev.get(scope) ?? 0) === submittedRev;
      if (sameRev) {
        this.drafts.delete(scope);
        this.bumpSessionDraftRev(scope);
        this.attachments.clear(scope);
        if (this.selected === scope) {
          const refs = this.getSessionRefs(scope);
          const form = this.root.querySelector<HTMLFormElement>('[data-session-compose]');
          const replyEditor = refs ? refs.replyEditor : form?.querySelector<HTMLElement>('[data-composer-editor="session"]');
          const input = refs ? refs.input : form?.querySelector<HTMLTextAreaElement>('textarea');
          if (input) input.value = '';
          if (replyEditor) { setComposerValue(replyEditor, '', []); resetComposerUndo(replyEditor, ''); }
        }
      }
      await this.refresh();
    });
  }

  /** 取消已登记、还在等这一轮结束的交接 */
  private cancelQueuedSwitch(item: CockpitItem): void {
    const queued = item.session.pendingSwitch;
    if (!queued) return;
    void this.action(async () => { await this.client.cancelSwitch(item.stage.id, item.stage.attempts, queued.requestId); await this.refresh(); });
  }

  /** 另开会话交给…（CK-09）：新 worktree 与新会话，补充说明取输入框里的内容 */
  private handoff(agentId: string, attempt: number, round: number, modelChoice = 'default', effortChoice?: string): void {
    const item = this.current;
    if (!item || !this.online || this.busy) return;
    this.guardWorkbenchUnsaved(() => {
      void this.executeHandoff(agentId, attempt, round, modelChoice, effortChoice);
    }, {
      desc: '转交并切换会话前是否保存以下文件的修改？',
      saveLabel: '保存并继续',
      discardChanges: true,
    });
  }

  private async executeHandoff(agentId: string, attempt: number, round: number, modelChoice = 'default', effortChoice?: string): Promise<void> {
    const item = this.current;
    if (!item || !this.online || this.busy) return;
    const editor = this.root.querySelector<HTMLElement>('[data-composer-editor="session"]');
    const note = (editor ? readComposerValue(editor) : this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea')?.value ?? '').trim();
    const { model, effort } = resolveHandoffPayloadModelEffort({
      mode: 'fork',
      resumesNative: false,
      modelChoice,
      effortChoice,
    });
    const scope = item.workItem.id;
    const submittedRev = this.sessionDraftRev.get(scope) ?? 0;
    const key = JSON.stringify([item.stage.id, attempt, round, agentId, model ?? '', effort ?? '', note]);
    if (this.handoffRequest?.key !== key) this.handoffRequest = { key, requestId: globalThis.crypto.randomUUID() };
    const requestId = this.handoffRequest.requestId;
    await this.runGuardedLifecycleAction(scope, '另开会话转交', async stop => {
      const result = await this.client.handoffSession(
        item.stage.id,
        attempt,
        {
          requestId,
          agentId,
          round,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(note ? { note } : {}),
        },
        stop ? { stopActiveDelegations: true } : undefined,
      );
      this.handoffRequest = undefined;
      this.switchTargets.delete(scope);
      if (this.handoffPalette?.workItemId === scope) this.closeHandoffPalette(false);
      const sameRev = (this.sessionDraftRev.get(scope) ?? 0) === submittedRev;
      if (sameRev) {
        this.drafts.delete(scope);
        this.bumpSessionDraftRev(scope);
        if (this.selected === scope) {
          const refs = this.getSessionRefs(scope);
          const replyEditor = refs ? refs.replyEditor : editor;
          const input = refs ? refs.input : this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea');
          if (input) input.value = '';
          if (replyEditor) { setComposerValue(replyEditor, '', []); resetComposerUndo(replyEditor, ''); }
        }
      }
      await this.refresh(); this.select(result.workItem.id);
    });
  }
  private isDarkTheme(): boolean {
    if (this.currentTheme === 'dark') return true;
    if (this.currentTheme === 'light') return false;
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  private destroyEditorHost(): void {
    this.editorHost?.destroy();
    this.editorHost = null;
    this.editorHostKey = '';
  }

  private destroyDiffHost(): void {
    this.diffHost?.destroy();
    this.diffHost = null;
    this.diffHostKey = '';
  }

  private cancelWorkbenchResize(): void {
    this.wbResizeCleanup?.();
    this.wbResizeCleanup = undefined;
  }

  private cancelNavResize(): void {
    this.navResizeCleanup?.();
    this.navResizeCleanup = undefined;
  }

  private updateNavWidth(px: number, persist: boolean, bodyWidth?: number): void {
    const clamped = persist
      ? saveNavWidthPx(px, bodyWidth)
      : clampNavWidthPx(px, bodyWidth);
    this.navWidthPx = clamped;
    const body = this.getShellRefs()?.body ?? this.root.querySelector<HTMLElement>('[data-cockpit-body]');
    body?.style.setProperty('--nav-w', `${clamped}px`);
  }

  private startNavResize(event: PointerEvent, handle: HTMLElement): void {
    if (event.button !== 0 && event.pointerType !== 'touch') return;
    const body = this.getShellRefs()?.body ?? this.root.querySelector<HTMLElement>('[data-cockpit-body]');
    if (!body || this.navCollapsed || this.activeView === 'skills') return;
    event.preventDefault();
    this.cancelNavResize();
    const rect = body.getBoundingClientRect();
    if (!rect.width || rect.width <= 0) return;
    body.classList.add('is-nav-resizing');
    handle.setPointerCapture?.(event.pointerId);

    let rafId: number | undefined;
    let pendingClientX = event.clientX;
    const applyWidth = (clientX: number, persist: boolean) => {
      const nextWidth = clientX - rect.left;
      const clamped = persist
        ? saveNavWidthPx(nextWidth, rect.width)
        : clampNavWidthPx(nextWidth, rect.width);
      this.navWidthPx = clamped;
      body.style.setProperty('--nav-w', `${clamped}px`);
      if (this.hasOpenPositionedPopover()) this.repositionOpenPopovers({ scrollSelected: false });
    };
    const onMove = (moveEvent: PointerEvent) => {
      pendingClientX = moveEvent.clientX;
      if (typeof requestAnimationFrame === 'function') {
        if (rafId === undefined) {
          rafId = requestAnimationFrame(() => {
            rafId = undefined;
            applyWidth(pendingClientX, false);
          });
        }
      } else {
        applyWidth(pendingClientX, false);
      }
    };
    const cleanup = () => {
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      rafId = undefined;
      body.classList.remove('is-nav-resizing');
      handle.releasePointerCapture?.(event.pointerId);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      this.navResizeCleanup = undefined;
    };
    const onUp = () => {
      applyWidth(pendingClientX, true);
      cleanup();
    };
    this.navResizeCleanup = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  private syncWorkbenchResponsiveNav(wasOpen: boolean, isOpen: boolean): void {
    if (!wasOpen && isOpen) {
      const width = typeof window !== 'undefined' ? window.innerWidth : 0;
      if (width >= WORKBENCH_OVERLAY_MAX_PX && width < WORKBENCH_AUTO_COLLAPSE_NAV_PX && !this.navCollapsed) {
        this.navCollapsed = true;
        this.navAutoCollapsedByWorkbench = true;
        this.renderRailState();
      }
    } else if (wasOpen && !isOpen && this.navAutoCollapsedByWorkbench) {
      this.navCollapsed = false;
      this.navAutoCollapsedByWorkbench = false;
      this.renderRailState();
    }
  }

  private clearWorkbenchTimers(): void {
    clearTimeout(this.wbTreeFilterTimer);
    this.wbTreeFilterTimer = undefined;
    for (const timer of this.wbAutoSaveTimers.values()) clearTimeout(timer);
    this.wbAutoSaveTimers.clear();
    for (const timer of this.wbFlashTimers.values()) clearTimeout(timer);
    this.wbFlashTimers.clear();
  }

  private clearAutoSaveTimer(tabId: string): void {
    const timer = this.wbAutoSaveTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.wbAutoSaveTimers.delete(tabId);
    }
  }

  private setWorkbenchState(next: WorkbenchState): void {
    const wasOpen = this.workbench.open;
    const previous = activeWorkbenchTab(this.workbench);
    if (previous?.kind === 'delegation' && next.activeTabId !== previous.id && this.collabIntervention?.id === previous.delegationId) this.collabIntervention = undefined;
    this.workbench = next;
    this.syncWorkbenchResponsiveNav(wasOpen, next.open);
    this.renderWorkbench();
    if (this.hasOpenPositionedPopover()) this.schedulePopoverReposition();
    const nextActive = activeWorkbenchTab(next);
    // 切换透视不重建主对话。只同步前后两张卡，保留阅读位置、主输入和键盘焦点。
    if (previous?.id !== nextActive?.id && (previous?.kind === 'delegation' || nextActive?.kind === 'delegation')) {
      const selectedId = nextActive?.kind === 'delegation' ? nextActive.delegationId : undefined;
      for (const card of this.root.querySelectorAll<HTMLElement>('[data-dlg-card]')) {
        const selected = card.dataset.dlgCard === selectedId;
        if (!selected && !card.classList.contains('is-selected')) continue;
        card.classList.toggle('is-selected', selected);
        const button = card.querySelector<HTMLButtonElement>('.dlg-inspect-btn');
        if (button) {
          button.setAttribute('aria-expanded', String(selected));
          button.title = selected ? '收起透视' : '在右侧透视子任务详情';
          button.querySelector('span')!.textContent = selected ? '收起透视' : '透视';
          if (!next.open) button.focus({ preventScroll: true });
        }
      }
    }
    if (previous?.id !== nextActive?.id && this.current?.session.collaboration?.pendingApprovals?.length && this.supportsCollaborationV3()) this.renderSession(this.current);
    const treeEligible = nextActive?.kind === 'file' || nextActive?.kind === 'diff';
    if (next.open && treeEligible && this.wbTreeOpen && !this.wbTreeData && !this.wbTreeLoading) {
      void this.loadWorkbenchTree();
    }
  }

  private resetWorkbench(): void {
    const wasOpen = this.workbench.open;
    this.cancelWorkbenchResize();
    this.cancelDelegationWorkbenchRender();
    this.delegationRoundsCache = undefined;
    this.clearWorkbenchTimers();
    this.wbSavingPromises.clear();
    this.destroyEditorHost();
    this.destroyDiffHost();
    this.stopChildDelegationStream();
    this.diffRequest++;
    this.delegationRequest++;
    this.fileRequest++;
    this.fileDiffRequest++;
    this.delegationRequest++;
    this.wbTreeRequest++;
    this.wbHotReloadRequest++;
    this.workbench = createWorkbenchState();
    this.diff = undefined;
    this.diffRound = undefined;
    this.diffExpanded = false;
    this.diffTrigger = undefined;
    this.file = undefined;
    this.fileTrigger = undefined;
    this.wbOpenMenuOpen = false;
    this.wbTreeQuery = '';
    this.wbTreeOnlyChanged = false;
    this.wbTreeLoading = false;
    this.wbTreeError = '';
    this.wbTreeData = undefined;
    this.wbTreeCollapsedDirs.clear();
    this.wbHotReloadSig = '';
    this.syncWorkbenchResponsiveNav(wasOpen, false);
  }

  private ensureExternalApps(): void {
    if (this.externalAppsLoaded || !this.opener.canOpenPaths || typeof this.opener.availableApps !== 'function') return;
    this.externalAppsLoaded = true;
    void this.opener.availableApps().then(apps => {
      if (this.lifetime.signal.aborted || !Array.isArray(apps) || !apps.length) return;
      this.availableExternalApps = apps;
      if (activeWorkbenchTab(this.workbench)?.kind === 'file') this.renderFile();
    }).catch(() => undefined);
  }

  private renderWorkbench(): void {
    const refs = this.getSessionRefs();
    const workspace = refs ? refs.workspace : this.root.querySelector<HTMLElement>('[data-session-workspace]');
    const pane = refs ? refs.workbenchPane : this.root.querySelector<HTMLElement>('[data-session-workbench]');
    const handle = refs ? refs.workbenchHandle : this.root.querySelector<HTMLElement>('[data-workbench-resize]');
    const tabsEl = refs ? refs.wbTabs : this.root.querySelector<HTMLElement>('[data-wb-tabs]');
    const maxBtn = refs ? refs.wbMaxBtn : this.root.querySelector<HTMLButtonElement>('[data-wb-maximize]');
    const diffDrawer = refs ? refs.diff : this.root.querySelector<HTMLElement>('[data-session-diff]');
    const fileDrawer = refs ? refs.wbFileDrawer : this.root.querySelector<HTMLElement>('[data-session-file]');
    const delegationDrawer = refs ? refs.wbDelegationDrawer : this.root.querySelector<HTMLElement>('[data-session-delegation]');
    if (!workspace || !pane || !diffDrawer || !fileDrawer) return;

    const active = activeWorkbenchTab(this.workbench);
    const isOpen = Boolean(this.workbench.open && active);
    // 工作台关闭且已处于干净收起态时的零开销快路径：避免每帧流式推流重复操作工作台 DOM 与树
    if (
      !isOpen
      && pane.hidden
      && !workspace.classList.contains('is-wb-open')
      && !this.editorHost
      && !this.diffHost
      && !this.childDelegationStreamAbort
      && diffDrawer.hidden
      && fileDrawer.hidden
      && (!delegationDrawer || delegationDrawer.hidden)
      && (!refs?.wbTreePane || refs.wbTreePane.hidden)
    ) {
      return;
    }

    // 同步父会话协作状态到已打开的 WorkbenchDelegationTab 元数据
    const parentDelegations = this.current?.session.collaboration?.delegations;
    if (parentDelegations?.length && this.workbench.tabs.some(t => t.kind === 'delegation')) {
      let changed = false;
      const syncedTabs = this.workbench.tabs.map(tab => {
        if (tab.kind !== 'delegation') return tab;
        const latest = parentDelegations.find(d => d.id === tab.delegationId);
        const resolvedName = this.agentName(latest?.targetAgentId ?? tab.targetAgentId);
        if ((!latest || latest === tab.delegation) && tab.targetAgentName === resolvedName) return tab;
        changed = true;
        return {
          ...tab,
          ...(latest ? {
            delegation: latest, title: latest.title, targetModel: latest.targetModel, targetAgentId: latest.targetAgentId, targetEngine: latest.targetEngine,
            childStageId: latest.childStageId, childWorkItemId: latest.childWorkItemId,
            ...(latest.childStageId !== tab.childStageId ? { item: undefined, loading: true } : {}),
          } : {}),
          targetAgentName: resolvedName,
        };
      });
      if (changed) this.workbench = { ...this.workbench, tabs: syncedTabs };
    }

    const activeAfterSync = activeWorkbenchTab(this.workbench);
    if (activeAfterSync?.kind === 'delegation' && activeAfterSync.delegation?.task) {
      const tab = activeAfterSync;
      const revision = tab.delegation!.task!.revision;
      if (tab.detailRevision !== revision && !tab.fetchingRevision && (!tab.loading || !!tab.detailRevision)) {
        tab.fetchingRevision = revision;
        void this.client.delegationDetail(tab.delegationId).then(detail => {
          this.updateDelegationTab(tab.delegationId, current => {
            if (current.childStageId !== detail.stage.id || (detail.delegation.task?.revision ?? 0) < revision) return { ...current, fetchingRevision: undefined };
            return { ...current, detailRevision: revision, fetchingRevision: undefined, loading: false, error: undefined,
              attempts: detail.attempts, controls: detail.controls, chainSummary: detail.chainSummary,
              item: current.item ?? { workItem: detail.workItem, stage: detail.stage, session: detail.session } };
          });
        }).catch(error => this.updateDelegationTab(tab.delegationId, current => ({ ...current, error: (error as Error).message, fetchingRevision: undefined, detailRevision: revision })));
      }
    }
    workspace.classList.toggle('is-wb-open', isOpen);
    workspace.classList.toggle('is-delegation-open', activeAfterSync?.kind === 'delegation');
    workspace.classList.toggle('is-wb-maximized', isOpen && this.workbench.maximized);
    workspace.style.setProperty('--workbench-w', `${this.workbenchWidthPct}%`);
    if (handle) handle.hidden = !isOpen || this.workbench.maximized;
    pane.hidden = !isOpen;

    if (maxBtn) {
      const maximized = isOpen && this.workbench.maximized;
      maxBtn.setAttribute('aria-pressed', maximized ? 'true' : 'false');
      maxBtn.setAttribute('aria-label', maximized ? '恢复分屏' : '展开工作台');
      maxBtn.title = maximized ? '恢复分屏' : '展开工作台';
      const iconHtml = maximized ? WB_ICONS.restore : WB_ICONS.expand;
      if (maxBtn.dataset.iconState !== String(maximized)) {
        maxBtn.dataset.iconState = String(maximized);
        maxBtn.innerHTML = iconHtml;
      }
    }

    if (tabsEl) {
      const tabsKey = isOpen
        ? JSON.stringify([this.workbench.activeTabId, this.workbench.tabs.map(tab => [
          tab.id,
          tab.kind,
          workbenchTabLabel(tab),
          workbenchTabTitle(tab),
          tab.kind === 'file' ? tab.result?.kind ?? '' : '',
          isFileTabDirty(tab),
          tab.kind === 'file' ? Boolean(tab.externalUpdatePending || tab.conflict) : false,
        ])])
        : 'closed';
      if (tabsEl.dataset.tabsKey !== tabsKey) {
        tabsEl.dataset.tabsKey = tabsKey;
        tabsEl.innerHTML = isOpen
          ? this.workbench.tabs.map(tab => {
            const isActive = tab.id === this.workbench.activeTabId;
            const icon = tab.kind === 'delegation'
              ? `<span class="agent-engine-mark ${agentEngineClass(tab.targetEngine)}" aria-hidden="true">${agentEngineIcon(tab.targetEngine)}</span>`
              : tab.kind === 'native_subagent'
                ? `<span class="agent-engine-mark ${agentEngineClass(tab.engine)}" aria-hidden="true">${agentEngineIcon(tab.engine)}</span>`
                : tab.kind === 'collab_timeline'
                  ? ICONS.collab
                  : tab.kind === 'diff'
                    ? WB_ICONS.diff
                    : tab.result?.kind === 'directory' ? WB_ICONS.folder : WB_ICONS.file;
            const label = workbenchTabLabel(tab);
            const title = workbenchTabTitle(tab);
            const dirtyDot = isFileTabDirty(tab)
              ? '<span class="wb-tab-dirty" data-wb-tab-dirty aria-label="未保存" title="未保存修改"></span>'
              : '';
            const extDot = tab.kind === 'file' && (tab.externalUpdatePending || tab.conflict)
              ? '<span class="wb-tab-ext" data-wb-tab-ext aria-label="外部已更新" title="文件已在磁盘更新"></span>'
              : '';
            return `<div class="wb-tab-item${isActive ? ' is-active' : ''}${isFileTabDirty(tab) ? ' is-dirty' : ''}" role="presentation"><button type="button" class="wb-tab" role="tab" data-wb-tab="${esc(tab.id)}" aria-selected="${isActive ? 'true' : 'false'}" title="${esc(title)}"><span class="wb-tab-icon">${icon}</span><span class="wb-tab-label">${esc(label)}</span>${dirtyDot}${extDot}</button><button type="button" class="wb-tab-close" data-wb-tab-close="${esc(tab.id)}" aria-label="关闭 ${esc(label)}" title="关闭标签页">${WB_ICONS.close}</button></div>`;
          }).join('')
          : '';
      }
    }

    this.renderWorkbenchTree();

    if (!isOpen || !activeAfterSync) {
      this.destroyEditorHost();
      this.destroyDiffHost();
      this.stopChildDelegationStream();
      diffDrawer.hidden = true;
      fileDrawer.hidden = true;
      if (delegationDrawer) delegationDrawer.hidden = true;
      this.diff = undefined;
      this.diffRound = undefined;
      this.diffExpanded = false;
      this.file = undefined;
      this.wbOpenMenuOpen = false;
      if (this.collabPopoverScope) this.positionCollabPopover(this.collabPopoverScope);
      return;
    }

    const activeTab = activeAfterSync;
    if (activeTab.kind === 'diff') {
      this.destroyEditorHost();
      this.stopChildDelegationStream();
      this.diff = activeTab.response;
      this.diffRound = activeTab.round;
      this.diffExpanded = activeTab.expanded;
      this.file = undefined;
      this.wbOpenMenuOpen = false;
      fileDrawer.hidden = true;
      if (delegationDrawer) delegationDrawer.hidden = true;
      diffDrawer.hidden = false;
      this.renderDiff(diffDrawer, activeTab);
    } else if (activeTab.kind === 'delegation') {
      this.destroyEditorHost();
      this.destroyDiffHost();
      this.file = undefined;
      this.wbOpenMenuOpen = false;
      diffDrawer.hidden = true;
      fileDrawer.hidden = true;
      if (delegationDrawer) {
        delegationDrawer.hidden = false;
        this.renderDelegationWorkbench(delegationDrawer, activeTab);
      }
      this.syncChildDelegationStream();
    } else if (activeTab.kind === 'collab_timeline') {
      this.destroyEditorHost();
      this.destroyDiffHost();
      this.stopChildDelegationStream();
      this.file = undefined;
      this.wbOpenMenuOpen = false;
      diffDrawer.hidden = true;
      fileDrawer.hidden = true;
      if (delegationDrawer) {
        delegationDrawer.hidden = false;
        if (activeTab.settings) this.renderV3Panel(delegationDrawer, this.panelFor('session'), true);
        else this.renderCollabTimelineWorkbench(delegationDrawer);
      }
    } else if (activeTab.kind === 'native_subagent') {
      this.destroyEditorHost();
      this.destroyDiffHost();
      this.stopChildDelegationStream();
      this.file = undefined;
      this.wbOpenMenuOpen = false;
      diffDrawer.hidden = true;
      fileDrawer.hidden = true;
      if (delegationDrawer) {
        delegationDrawer.hidden = false;
        this.renderNativeSubagentWorkbench(delegationDrawer, activeTab);
      }
    } else {
      this.destroyDiffHost();
      this.stopChildDelegationStream();
      this.file = activeTab;
      diffDrawer.hidden = true;
      if (delegationDrawer) delegationDrawer.hidden = true;
      fileDrawer.hidden = false;
      this.renderFile();
    }
    if (this.collabPopoverScope) this.positionCollabPopover(this.collabPopoverScope);
  }

  private toggleWorkbenchTree(): void {
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind === 'delegation') {
      this.wbDlgOutlineOpen = !this.wbDlgOutlineOpen;
      this.renderWorkbenchTree();
      const drawer = this.root.querySelector<HTMLElement>('[data-session-delegation]');
      if (drawer && !drawer.hidden) this.renderDelegationWorkbench(drawer, active);
      return;
    }
    this.wbTreeOpen = saveWorkbenchTreeOpen(!this.wbTreeOpen);
    this.renderWorkbenchTree();
    if (this.wbTreeOpen && this.workbench.open) {
      void this.loadWorkbenchTree(Boolean(this.wbTreeData));
    }
  }

  private async openWorkbenchRootWithTree(trigger?: HTMLElement): Promise<void> {
    this.wbTreeOpen = saveWorkbenchTreeOpen(true);
    void this.loadWorkbenchTree(false);
    await this.openFile({ path: '.' }, trigger);
  }

  private async loadWorkbenchTree(silent = false): Promise<void> {
    const item = this.current;
    if (!item || typeof this.client.sessionFileTree !== 'function') return;
    if (item.stage.attempts <= 0 || (!item.session.worktree && !isWorktreeUnloaded(item))) return;
    const req = ++this.wbTreeRequest;
    if (!silent) {
      this.wbTreeLoading = true;
      this.wbTreeError = '';
      this.renderWorkbenchTree();
    }
    try {
      const response = await this.client.sessionFileTree(item.stage.id, item.stage.attempts, {
        query: this.wbTreeQuery,
        onlyChanged: this.wbTreeOnlyChanged,
      });
      if (req !== this.wbTreeRequest || this.current?.workItem.id !== item.workItem.id) return;
      this.wbTreeData = response;
      this.wbTreeLoading = false;
      this.wbTreeError = '';
      this.renderWorkbenchTree();
    } catch (error) {
      if (req !== this.wbTreeRequest || this.current?.workItem.id !== item.workItem.id) return;
      this.wbTreeLoading = false;
      this.wbTreeError = (error as Error).message;
      this.renderWorkbenchTree();
    }
  }

  private renderWorkbenchTree(): void {
    const refs = this.getSessionRefs();
    const pane = refs ? refs.wbTreePane : this.root.querySelector<HTMLElement>('[data-wb-tree-pane]');
    const toggleBtn = refs ? refs.wbTreeToggleBtn : this.root.querySelector<HTMLButtonElement>('[data-wb-toggle-tree]');
    const active = activeWorkbenchTab(this.workbench);
    const isOpen = Boolean(this.workbench.open && active);
    const isDelegationTab = active?.kind === 'delegation';
    const isTimelineTab = active?.kind === 'collab_timeline';
    const showingSplitDiff = (active?.kind === 'file' && (active.diffMode === 'split' || Boolean(active.conflict && active.conflictViewingDiff)))
      || (active?.kind === 'diff' && active.viewMode === 'split');
    const showTree = isOpen && !isDelegationTab && !isTimelineTab && this.wbTreeOpen && !showingSplitDiff;
    if (toggleBtn) {
      if (isDelegationTab) {
        toggleBtn.hidden = false;
        toggleBtn.classList.add('wb-outline-btn');
        toggleBtn.setAttribute('aria-pressed', this.wbDlgOutlineOpen ? 'true' : 'false');
        toggleBtn.classList.toggle('is-active', this.wbDlgOutlineOpen);
        toggleBtn.setAttribute('aria-label', this.wbDlgOutlineOpen ? '收起子任务大纲' : '展开子任务大纲');
        toggleBtn.title = this.wbDlgOutlineOpen ? '收起子任务大纲' : '展开子任务大纲（复检轮次与涉及文件）';
        if (toggleBtn.dataset.btnMode !== 'outline') {
          toggleBtn.dataset.btnMode = 'outline';
          toggleBtn.innerHTML = `${WB_ICONS.tree}<span class="wb-outline-btn-label">大纲</span>`;
        }
      } else if (isTimelineTab) {
        toggleBtn.hidden = true;
      } else {
        toggleBtn.hidden = false;
        toggleBtn.classList.remove('wb-outline-btn');
        toggleBtn.setAttribute('aria-pressed', showTree ? 'true' : 'false');
        toggleBtn.classList.toggle('is-active', showTree);
        toggleBtn.setAttribute('aria-label', showTree ? '收起文件树' : '展开文件树');
        toggleBtn.title = showTree ? '收起文件树' : '展开文件树';
        if (toggleBtn.dataset.btnMode !== 'tree') {
          toggleBtn.dataset.btnMode = 'tree';
          toggleBtn.innerHTML = WB_ICONS.tree;
        }
      }
    }
    if (!pane) return;
    pane.hidden = !showTree;
    if (!showTree) return;

    if (!pane.querySelector('[data-wb-tree-filter]')) {
      pane.innerHTML = `<div class="wb-tree-head"><span class="wb-tree-root" data-wb-tree-root>worktree</span><button type="button" class="wb-icon-btn wb-tree-refresh" data-wb-tree-refresh aria-label="刷新文件树" title="刷新文件树">${WB_ICONS.refresh}</button></div><div class="wb-tree-controls"><input type="search" class="wb-tree-filter" data-wb-tree-filter placeholder="筛选文件…" aria-label="筛选文件" autocomplete="off" spellcheck="false"><div class="wb-tree-scope" role="group" aria-label="文件范围" data-wb-tree-scope-bar></div></div><div class="wb-tree-body" data-wb-tree-body></div>`;
    }

    const rootEl = pane.querySelector<HTMLElement>('[data-wb-tree-root]')!;
    const filterEl = pane.querySelector<HTMLInputElement>('[data-wb-tree-filter]')!;
    const scopeBar = pane.querySelector<HTMLElement>('[data-wb-tree-scope-bar]')!;
    const bodyEl = pane.querySelector<HTMLElement>('[data-wb-tree-body]')!;

    const rootLabel = this.wbTreeData?.root
      ? (this.wbTreeData.root.replace(/\/+$/, '').split('/').pop() || 'worktree')
      : (this.current?.session.worktree?.replace(/\/+$/, '').split('/').pop() || 'worktree');
    if (rootEl.textContent !== rootLabel) rootEl.textContent = rootLabel;
    if (document.activeElement !== filterEl && filterEl.value !== this.wbTreeQuery) {
      filterEl.value = this.wbTreeQuery;
    }

    const totalCount = this.wbTreeData?.totalFiles;
    const changedCount = this.wbTreeData?.changedCount;
    const scopeKey = JSON.stringify([this.wbTreeOnlyChanged, totalCount ?? -1, changedCount ?? -1]);
    if (scopeBar.dataset.scopeKey !== scopeKey) {
      scopeBar.dataset.scopeKey = scopeKey;
      scopeBar.innerHTML = `<button type="button" class="wb-seg-btn${!this.wbTreeOnlyChanged ? ' is-active' : ''}" data-wb-tree-scope="all" aria-pressed="${!this.wbTreeOnlyChanged ? 'true' : 'false'}">全部${totalCount !== undefined ? ` <span class="n">${totalCount}</span>` : ''}</button><button type="button" class="wb-seg-btn${this.wbTreeOnlyChanged ? ' is-active' : ''}" data-wb-tree-scope="changed" aria-pressed="${this.wbTreeOnlyChanged ? 'true' : 'false'}">改动${changedCount !== undefined ? ` <span class="n">${changedCount}</span>` : ''}</button>`;
    }

    const activeFilePath = active?.kind === 'file' ? (active.result?.path ?? active.ref.path) : '';
    const collapsedKey = [...this.wbTreeCollapsedDirs].sort().join('\0');
    const bodyKey = JSON.stringify([
      this.wbTreeLoading,
      this.wbTreeError,
      this.wbTreeQuery,
      this.wbTreeOnlyChanged,
      activeFilePath,
      collapsedKey,
      this.wbTreeData?.truncated ?? false,
      this.wbTreeData?.fromArchive ?? false,
      this.wbTreeData?.entries.length ?? -1,
      this.wbTreeData?.entries.map(e => `${e.path}:${e.gitStatus ?? ''}`).join('|') ?? '',
    ]);
    if (bodyEl.dataset.bodyKey === bodyKey) return;
    bodyEl.dataset.bodyKey = bodyKey;

    if (this.wbTreeError) {
      bodyEl.innerHTML = `<p class="setup-note wb-tree-note">${esc(this.wbTreeError)}</p>`;
      return;
    }
    if (this.wbTreeLoading && !this.wbTreeData) {
      bodyEl.innerHTML = '<p class="setup-note wb-tree-note">正在读取文件树…</p>';
      return;
    }
    const entries = this.wbTreeData?.entries ?? [];
    if (!entries.length) {
      bodyEl.innerHTML = `<p class="setup-note wb-tree-note">${this.wbTreeOnlyChanged ? '当前没有改动文件' : this.wbTreeQuery.trim() ? '没有匹配的文件' : '工作区为空'}</p>`;
      return;
    }
    const tree = buildWorkbenchTree(entries);
    const forceExpand = Boolean(this.wbTreeQuery.trim() || this.wbTreeOnlyChanged);
    const visible = flattenVisibleTreeNodes(tree, this.wbTreeCollapsedDirs, forceExpand);
    const notes: string[] = [];
    if (this.wbTreeData?.fromArchive) notes.push('来自已释放工作区的只读快照');
    if (this.wbTreeData?.truncated) notes.push('目录较大，仅展示前 3000 项');
    const noteHtml = notes.length ? `<p class="setup-note wb-tree-note">${esc(notes.join(' · '))}</p>` : '';
    bodyEl.innerHTML = `${noteHtml}<ul class="wb-tree-list" role="tree">${visible.map(node => {
      const indent = 6 + node.depth * 12;
      if (node.type === 'directory') {
        const expanded = forceExpand || !this.wbTreeCollapsedDirs.has(node.path);
        const dot = node.changedInside ? '<span class="wb-tree-changed-dot" aria-hidden="true"></span>' : '';
        return `<li role="treeitem" aria-expanded="${expanded ? 'true' : 'false'}"><button type="button" class="wb-tree-row is-dir${expanded ? ' is-open' : ''}" style="padding-left:${indent}px" data-wb-tree-dir="${esc(node.path)}" title="${esc(node.path)}"><span class="wb-tree-chevron">${WB_ICONS.chevronRight}</span><span class="wb-tree-icon">${WB_ICONS.folder}</span><span class="wb-tree-name">${esc(node.name)}</span>${dot}</button></li>`;
      }
      const isCurrent = node.path === activeFilePath;
      const badge = node.gitStatus ? `<span class="wb-git-badge is-${esc(node.gitStatus === '?' ? 'U' : node.gitStatus)}" data-wb-git-status="${esc(node.gitStatus)}">${esc(node.gitStatus)}</span>` : '';
      return `<li role="treeitem" aria-selected="${isCurrent ? 'true' : 'false'}"><button type="button" class="wb-tree-row is-file${isCurrent ? ' is-active' : ''}" style="padding-left:${indent + 12}px" data-wb-tree-file="${esc(node.path)}" title="${esc(node.path)}"><span class="wb-tree-icon">${WB_ICONS.file}</span><span class="wb-tree-name">${esc(node.name)}</span>${badge}</button></li>`;
    }).join('')}</ul>`;
  }

  private activateWorkbenchTab(tabId: string): void {
    if (!this.workbench.tabs.some(tab => tab.id === tabId)) return;
    this.wbOpenMenuOpen = false;
    this.setWorkbenchState({ ...this.workbench, open: true, activeTabId: tabId });
  }

  private forceCloseTab(tabId: string): void {
    const target = this.workbench.tabs.find(tab => tab.id === tabId);
    if (!target) return;
    this.clearAutoSaveTimer(tabId);
    this.wbSavingPromises.delete(tabId);
    if (target.kind === 'diff') this.diffRequest++;
    else if (target.kind === 'delegation') this.delegationRequest++;
    else { this.fileRequest++; this.fileDiffRequest++; }
    this.wbOpenMenuOpen = false;
    const next = closeWorkbenchTab(this.workbench, tabId);
    this.setWorkbenchState(next);
    if (!next.open) {
      if (target.kind === 'file' && this.fileTrigger?.isConnected) this.fileTrigger.focus();
      else if (target.kind === 'diff') {
        (this.diffTrigger?.isConnected ? this.diffTrigger : this.root.querySelector<HTMLElement>('[data-session-overview-toggle]'))?.focus();
      }
    }
  }

  private closeWorkbenchTabById(tabId: string, force = false): void {
    const target = this.workbench.tabs.find(tab => tab.id === tabId);
    if (!target) return;
    if (!force && isFileTabDirty(target)) {
      this.openWorkbenchUnsavedConfirm('close-tab', [target as WorkbenchFileTab], tabId);
      return;
    }
    this.forceCloseTab(tabId);
  }

  private forceCloseWorkbench(): void {
    const active = activeWorkbenchTab(this.workbench);
    this.clearWorkbenchTimers();
    this.wbSavingPromises.clear();
    this.diffRequest++;
    this.delegationRequest++;
    this.fileRequest++;
    this.fileDiffRequest++;
    this.wbOpenMenuOpen = false;
    this.setWorkbenchState(createWorkbenchState());
    if (active?.kind === 'file' && this.fileTrigger?.isConnected) this.fileTrigger.focus();
    else if (active?.kind === 'diff') {
      (this.diffTrigger?.isConnected ? this.diffTrigger : this.root.querySelector<HTMLElement>('[data-session-overview-toggle]'))?.focus();
    }
  }

  private closeWorkbench(force = false): void {
    if (!force) {
      const dirty = dirtyFileTabs(this.workbench);
      if (dirty.length) {
        this.openWorkbenchUnsavedConfirm('close-workbench', dirty);
        return;
      }
    }
    this.forceCloseWorkbench();
  }

  private isWorkbenchUnsavedSaving(): boolean {
    return this.confirmDialog?.kind === 'workbench-unsaved' && Boolean(this.confirmDialog.saving);
  }

  private isConfirmDialogBusy(): boolean {
    return this.busy || this.isWorkbenchUnsavedSaving();
  }

  private rescheduleWorkbenchAutoSave(): void {
    if (!this.wbAutoSave) return;
    for (const tab of dirtyFileTabs(this.workbench)) {
      if (!tab.saving && !tab.conflict && this.canEditFileTab(tab).editable) {
        this.scheduleAutoSave(tab.id);
      }
    }
  }

  private discardDirtyFileTabs(): void {
    const dirty = dirtyFileTabs(this.workbench);
    if (!dirty.length) return;
    for (const tab of dirty) this.clearAutoSaveTimer(tab.id);
    const nextTabs = this.workbench.tabs.map(tab => {
      if (tab.kind !== 'file' || !tab.dirty) return tab;
      return {
        ...tab,
        draftContent: undefined,
        dirty: false,
        canUndo: false,
        canRedo: false,
        saveError: undefined,
        conflict: undefined,
        conflictViewingDiff: false,
      };
    });
    this.setWorkbenchState({ ...this.workbench, tabs: nextTabs });
  }

  private guardWorkbenchUnsaved(
    proceed: () => void,
    options?: { desc?: string; saveLabel?: string; discardChanges?: boolean },
  ): void {
    if (this.isWorkbenchUnsavedSaving()) return;
    const dirty = dirtyFileTabs(this.workbench);
    if (!dirty.length) {
      proceed();
      return;
    }
    this.openWorkbenchUnsavedConfirm('leave-session', dirty, undefined, {
      promptDesc: options?.desc ?? '离开当前会话前是否保存以下文件的修改？',
      saveLabel: options?.saveLabel ?? '保存并继续',
      discardChanges: options?.discardChanges,
      proceed,
    });
  }

  private openWorkbenchUnsavedConfirm(
    action: 'close-tab' | 'close-workbench' | 'leave-session',
    tabs: WorkbenchFileTab[],
    tabId?: string,
    extra?: { promptDesc?: string; saveLabel?: string; discardChanges?: boolean; proceed?: () => void },
  ): void {
    this.confirmDialog = {
      kind: 'workbench-unsaved',
      action,
      ...(tabId ? { tabId } : {}),
      files: tabs.map(tab => tab.result?.path ?? tab.ref.path),
      ...(extra?.promptDesc ? { promptDesc: extra.promptDesc } : {}),
      ...(extra?.saveLabel ? { saveLabel: extra.saveLabel } : {}),
      ...(extra?.discardChanges ? { discardChanges: extra.discardChanges } : {}),
      ...(extra?.proceed ? { proceed: extra.proceed } : {}),
    };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
  }

  private cancelConfirmDialog(): void {
    if (this.isConfirmDialogBusy()) return;
    const wasUnsaved = this.confirmDialog?.kind === 'workbench-unsaved';
    this.closeConfirmDialog();
    if (wasUnsaved && this.wbAutoSave) this.rescheduleWorkbenchAutoSave();
  }

  private confirmWorkbenchUnsavedDiscard(): void {
    if (this.confirmDialog?.kind !== 'workbench-unsaved' || this.confirmDialog.saving) return;
    const { action, tabId, discardChanges, proceed } = this.confirmDialog;
    this.closeConfirmDialog();
    if (action === 'close-tab' && tabId) this.forceCloseTab(tabId);
    else if (action === 'close-workbench') this.forceCloseWorkbench();
    else {
      this.clearWorkbenchTimers();
      if (discardChanges) this.discardDirtyFileTabs();
      proceed?.();
    }
  }

  private async confirmWorkbenchUnsavedSaveAndClose(): Promise<void> {
    if (this.confirmDialog?.kind !== 'workbench-unsaved' || this.confirmDialog.saving) return;
    const { action, tabId, proceed } = this.confirmDialog;
    const sourceWorkItemId = this.selected;
    const targets = action === 'close-tab' && tabId
      ? this.workbench.tabs.filter((tab): tab is WorkbenchFileTab => tab.kind === 'file' && tab.id === tabId && Boolean(tab.dirty))
      : dirtyFileTabs(this.workbench);
    this.confirmDialog = { ...this.confirmDialog, saving: true, error: undefined };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    for (const tab of targets) {
      const ok = await this.saveFileTab(tab.id);
      if (this.lifetime.signal.aborted || this.selected !== sourceWorkItemId) {
        this.closeConfirmDialog();
        return;
      }
      if (!ok) {
        this.closeConfirmDialog();
        if (this.activeView !== 'sessions') {
          this.activeView = 'sessions';
          this.render();
        }
        this.activateWorkbenchTab(tab.id);
        return;
      }
    }
    const remainingDirty = action === 'close-tab' && tabId
      ? this.workbench.tabs.filter((tab): tab is WorkbenchFileTab => tab.kind === 'file' && tab.id === tabId && Boolean(tab.dirty))
      : dirtyFileTabs(this.workbench);
    if (remainingDirty.length > 0) {
      this.closeConfirmDialog();
      if (this.activeView !== 'sessions') {
        this.activeView = 'sessions';
        this.render();
      }
      this.activateWorkbenchTab(remainingDirty[0].id);
      return;
    }
    this.closeConfirmDialog();
    if (action === 'close-tab' && tabId) this.forceCloseTab(tabId);
    else if (action === 'close-workbench') this.forceCloseWorkbench();
    else proceed?.();
  }

  private toggleWorkbenchMaximize(): void {
    if (!this.workbench.open) return;
    this.setWorkbenchState({ ...this.workbench, maximized: !this.workbench.maximized });
  }

  private updateWorkbenchWidth(pct: number, persist: boolean): void {
    const clamped = persist
      ? saveWorkbenchWidthPct(pct)
      : clampWorkbenchWidthPct(pct);
    this.workbenchWidthPct = clamped;
    const workspace = this.root.querySelector<HTMLElement>('[data-session-workspace]');
    workspace?.style.setProperty('--workbench-w', `${clamped}%`);
  }

  private startWorkbenchResize(event: PointerEvent, handle: HTMLElement): void {
    if (event.button !== 0 && event.pointerType !== 'touch') return;
    const workspace = this.root.querySelector<HTMLElement>('[data-session-workspace]');
    if (!workspace || !this.workbench.open || this.workbench.maximized) return;
    event.preventDefault();
    this.cancelWorkbenchResize();
    const rect = workspace.getBoundingClientRect();
    if (!rect.width || rect.width <= 0) return;
    workspace.classList.add('is-wb-resizing');
    handle.setPointerCapture?.(event.pointerId);

    let rafId: number | undefined;
    let pendingClientX = event.clientX;
    const applyPct = (clientX: number, persist: boolean) => {
      const rightWidth = rect.right - clientX;
      const pct = (rightWidth / rect.width) * 100;
      const clamped = persist ? saveWorkbenchWidthPct(pct) : clampWorkbenchWidthPct(pct);
      this.workbenchWidthPct = clamped;
      workspace.style.setProperty('--workbench-w', `${clamped}%`);
      if (this.hasOpenPositionedPopover()) this.repositionOpenPopovers({ scrollSelected: false });
    };
    const onMove = (moveEvent: PointerEvent) => {
      pendingClientX = moveEvent.clientX;
      if (typeof requestAnimationFrame === 'function') {
        if (rafId === undefined) {
          rafId = requestAnimationFrame(() => {
            rafId = undefined;
            applyPct(pendingClientX, false);
          });
        }
      } else {
        applyPct(pendingClientX, false);
      }
    };
    const cleanup = () => {
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      rafId = undefined;
      workspace.classList.remove('is-wb-resizing');
      handle.releasePointerCapture?.(event.pointerId);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      this.wbResizeCleanup = undefined;
    };
    const onUp = () => {
      applyPct(pendingClientX, true);
      cleanup();
    };
    this.wbResizeCleanup = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  private renderDiff(target: HTMLElement, tab?: WorkbenchDiffTab): void {
    const activeTab = tab ?? (activeWorkbenchTab(this.workbench)?.kind === 'diff' ? activeWorkbenchTab(this.workbench) as WorkbenchDiffTab : undefined);
    const current = this.diff?.current;
    const isLocalMode = Boolean(this.current && effectiveSessionWorkspaceMode(this.current) === 'local');
    const viewMode: PatchDiffViewMode = activeTab?.viewMode ?? 'unified';
    const filesCollapsed = Boolean(activeTab?.filesCollapsed);
    const patch = current ? (this.diffExpanded ? current.patch : current.patch.slice(0, DIFF_PREVIEW_LENGTH)) : '';
    const binary = Boolean(current?.files.find(file => file.path === current.selectedFile)?.binary);
    const parsed = current && !binary && patch ? parseUnifiedPatch(patch) : undefined;
    const useCmDiff = Boolean(!isJsdomEnvironment() && parsed?.hasHunks);
    const key = JSON.stringify([
      activeTab?.delegationId,
      activeTab?.delegationTitle,
      current?.tree,
      current?.round,
      current?.scope,
      current?.selectedFile,
      current?.truncated,
      current?.fromArchive,
      this.diff?.reason,
      this.diffRound,
      this.diffExpanded,
      viewMode,
      filesCollapsed,
      this.busy,
      this.online,
      isLocalMode,
      useCmDiff,
      patch.length,
    ]);
    if (target.dataset.diffKey === key) return;
    target.dataset.diffKey = key;
    this.destroyDiffHost();

    const title = activeTab?.delegationId
      ? `子任务「${activeTab.delegationTitle ?? activeTab.delegationId}」的改动`
      : current?.scope === 'round' || this.diffRound !== undefined
        ? `第 ${current?.round ?? this.diffRound} 轮的改动`
        : '起点至当前的改动';
    const notes: string[] = [];
    if (current?.truncated) notes.push('文件过大，仅显示部分 diff');
    if (current?.fromArchive) notes.push('来自已释放工作区的归档快照');
    if (isLocalMode && current) notes.push('本地模式基于启动快照，期间同目录外部或并发修改会一并计入');
    const totalAdd = current ? current.files.reduce((sum, file) => sum + file.additions, 0) : 0;
    const totalDel = current ? current.files.reduce((sum, file) => sum + file.deletions, 0) : 0;
    const totalStatsHtml = current
      ? `<span class="session-diff-bar-stats n">${totalAdd > 0 ? `<span class="is-add">+${totalAdd}</span>` : ''}${totalDel > 0 ? `<span class="is-del">−${totalDel}</span>` : ''}</span>`
      : '';
    const filesToggleBtn = current
      ? `<button type="button" class="wb-icon-btn" data-session-diff-files-toggle aria-pressed="${!filesCollapsed ? 'true' : 'false'}" aria-label="${filesCollapsed ? '展开改动文件列表' : '收起改动文件列表'}" title="${filesCollapsed ? '展开改动文件列表' : '收起改动文件列表'}">${WB_ICONS.tree}</button>`
      : '';
    const closeBtn = `<button type="button" class="wb-icon-btn" data-session-diff-close aria-label="关闭改动视图" title="关闭">${WB_ICONS.close}</button>`;
    const barHtml = `<div class="session-diff-bar"><div class="session-diff-bar-left"><strong class="session-diff-bar-title">${esc(title)}</strong>${current ? `<span class="session-diff-bar-count">${current.files.length} 个文件</span>${totalStatsHtml}` : ''}</div><div class="session-diff-bar-actions">${filesToggleBtn}${closeBtn}</div></div>${notes.length ? `<p class="setup-note session-diff-note">${esc(notes.join(' · '))}</p>` : ''}`;

    if (!current) {
      target.innerHTML = `${barHtml}<p class="setup-note wb-meta-line">${esc(this.diff?.reason ?? '还没有可显示的改动快照。')}</p>`;
      return;
    }

    const filesHtml = current.files.map((file, index) => {
      const { dir, name } = splitDiffFilePath(file.path);
      const badgeClass = file.status === '?' ? 'U' : file.status;
      const numsHtml = file.binary
        ? '<span class="is-zero">二进制</span>'
        : `${file.additions > 0 ? `<span class="is-add">+${file.additions}</span>` : ''}${file.deletions > 0 ? `<span class="is-del">−${file.deletions}</span>` : ''}${file.additions === 0 && file.deletions === 0 ? '<span class="is-zero">0</span>' : ''}`;
      return `<button class="session-diff-file-btn" type="button" data-session-diff-file="${index}" aria-pressed="${file.path === current.selectedFile}" title="${esc(file.path)}"${this.online && !this.busy ? '' : ' disabled'}><span class="session-diff-file-top"><span class="wb-git-badge is-${esc(badgeClass)}">${esc(file.status)}</span><span class="session-diff-fname">${esc(name)}</span><span class="session-diff-fnums n">${numsHtml}</span></span>${dir ? `<span class="session-diff-fdir">${esc(dir)}</span>` : ''}</button>`;
    }).join('') || '<p class="setup-note wb-tree-note">没有文件改动</p>';

    const selectedMeta = current.files.find(file => file.path === current.selectedFile);
    const selectedStats = selectedMeta && !selectedMeta.binary
      ? `<span class="session-diff-bar-stats n">${selectedMeta.additions > 0 ? `<span class="is-add">+${selectedMeta.additions}</span>` : ''}${selectedMeta.deletions > 0 ? `<span class="is-del">−${selectedMeta.deletions}</span>` : ''}</span>`
      : '';
    const viewSegHtml = !binary && parsed?.hasHunks
      ? `<span class="wb-diff-seg" role="group" aria-label="对比布局"><button type="button" class="wb-seg-btn${viewMode === 'unified' ? ' is-active' : ''}" data-session-diff-view="unified" aria-pressed="${viewMode === 'unified' ? 'true' : 'false'}">行内</button><button type="button" class="wb-seg-btn${viewMode === 'split' ? ' is-active' : ''}" data-session-diff-view="split" aria-pressed="${viewMode === 'split' ? 'true' : 'false'}">分栏</button></span>`
      : '';
    const readerHeadHtml = current.selectedFile !== undefined
      ? `<div class="session-diff-reader-head"><span class="session-diff-reader-path" title="${esc(current.selectedFile)}"><code>${esc(current.selectedFile)}</code>${selectedStats}</span><span class="session-diff-reader-actions">${viewSegHtml}<button class="btn-line wb-tool-btn" type="button" data-file-open-path="${esc(current.selectedFile)}">打开文件</button></span></div>`
      : '';
    const highlighted = useCmDiff
      ? ''
      : highlightUnifiedDiff(patch);
    const expandBtnHtml = !this.diffExpanded && current.patch.length > DIFF_PREVIEW_LENGTH
      ? '<div class="session-diff-expand-wrap"><button class="btn-line wb-tool-btn" type="button" data-session-diff-expand>显示完整 diff</button></div>'
      : '';

    target.innerHTML = `${barHtml}<div class="session-diff-body${filesCollapsed ? ' is-files-collapsed' : ''}"><nav class="session-diff-files" aria-label="改动文件"${filesCollapsed ? ' hidden' : ''}>${filesHtml}</nav><div class="session-diff-reader">${readerHeadHtml}${binary ? '<p class="setup-note wb-meta-line">该文件为二进制，无法显示文本差异。</p>' : ''}${useCmDiff ? '<div class="wb-diff-host" data-wb-diff-host tabindex="0" aria-label="文件差异"></div>' : `<pre class="session-diff-patch" tabindex="0" aria-label="文件差异"><code>${highlighted}</code></pre>`}${expandBtnHtml}</div></div>`;

    if (useCmDiff && parsed) {
      const hostEl = target.querySelector<HTMLElement>('[data-wb-diff-host]');
      if (hostEl) {
        this.diffHostKey = `${current.selectedFile ?? ''}:${viewMode}:${patch.length}`;
        this.diffHost = createLazyCodeMirrorPatchDiffHost(hostEl, {
          path: current.selectedFile ?? '',
          parsed,
          viewMode,
          dark: this.isDarkTheme(),
        });
      }
    }
  }

  private async openDiff(round?: number, file?: string, trigger?: HTMLElement): Promise<void> {
    const item = this.current;
    if (!item || this.busy || !this.online) return;
    this.closeHandoffPalette(false);
    const request = ++this.diffRequest;
    if (trigger) this.diffTrigger = trigger;
    await this.action(async () => {
      let response: LocalDiffResponse;
      try { response = await this.client.sessionDiffs(item.stage.id, item.stage.attempts, round, file); }
      catch (error) { response = { rounds: [], reason: `读取改动失败：${(error as Error).message}` }; }
      if (this.current?.workItem.id !== item.workItem.id || request !== this.diffRequest) return;
      const existing = this.workbench.tabs.find(candidate => candidate.kind === 'diff' && candidate.id === diffTabId(round)) as WorkbenchDiffTab | undefined;
      const tab: WorkbenchDiffTab = {
        kind: 'diff',
        id: diffTabId(round),
        round,
        response,
        expanded: false,
        loading: false,
        viewMode: existing?.viewMode ?? 'unified',
        filesCollapsed: existing?.filesCollapsed ?? false,
      };
      this.setWorkbenchState(upsertWorkbenchTab(this.workbench, tab));
    });
    if (request === this.diffRequest) {
      const drawer = this.root.querySelector<HTMLElement>('[data-session-diff]:not([hidden])');
      (file === undefined ? drawer : drawer?.querySelector<HTMLElement>('[data-session-diff-file][aria-pressed="true"]') ?? drawer)?.focus({ preventScroll: true });
    }
  }

  // ===== CD-04：右侧分屏工作台子会话透视、子 SSE 增量流与子任务 Diff / 审批 / 追问 =====

  private stopChildDelegationStream(): void {
    this.childDelegationStreamAbort?.abort();
    this.childDelegationStreamAbort = undefined;
    this.childDelegationStreamStageId = undefined;
  }

  private cancelDelegationWorkbenchRender(): void {
    if (this.delegationRenderRaf !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.delegationRenderRaf);
    }
    this.delegationRenderRaf = undefined;
  }

  private scheduleDelegationWorkbenchRender(): void {
    if (this.lifetime.signal.aborted) return;
    const flush = () => {
      this.delegationRenderRaf = undefined;
      if (this.lifetime.signal.aborted) return;
      const active = activeWorkbenchTab(this.workbench);
      if (active?.kind !== 'delegation') return;
      const drawer = this.root.querySelector<HTMLElement>('[data-session-delegation]');
      if (drawer && !drawer.hidden) this.renderDelegationWorkbench(drawer, active);
    };
    if (typeof requestAnimationFrame !== 'function') {
      flush();
      return;
    }
    if (this.delegationRenderRaf !== undefined) return;
    this.delegationRenderRaf = requestAnimationFrame(flush);
  }

  private updateDelegationTab(
    delegationId: string,
    updater: (tab: WorkbenchDelegationTab) => WorkbenchDelegationTab,
    options: { deferRender?: boolean } = {},
  ): void {
    const id = delegationTabId(delegationId);
    const idx = this.workbench.tabs.findIndex(t => t.kind === 'delegation' && t.id === id);
    if (idx < 0) return;
    const prev = this.workbench.tabs[idx] as WorkbenchDelegationTab;
    const nextTab = updater(prev);
    this.workbench = {
      ...this.workbench,
      tabs: [...this.workbench.tabs.slice(0, idx), nextTab, ...this.workbench.tabs.slice(idx + 1)],
    };
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind === 'delegation' && active.id === id) {
      if (options.deferRender) {
        this.scheduleDelegationWorkbenchRender();
      } else {
        this.cancelDelegationWorkbenchRender();
        const drawer = this.root.querySelector<HTMLElement>('[data-session-delegation]');
        if (drawer && !drawer.hidden) this.renderDelegationWorkbench(drawer, nextTab);
      }
    }
  }

  private syncChildDelegationStream(): void {
    if (this.lifetime.signal.aborted || !this.data?.sessionStream || this.sessionStreamUnsupported) {
      this.stopChildDelegationStream();
      return;
    }
    const active = activeWorkbenchTab(this.workbench);
    if (!active || active.kind !== 'delegation') {
      this.stopChildDelegationStream();
      return;
    }
    const childStageId = active.childStageId;
    if (!childStageId || this.goneStreamStages.has(childStageId)) {
      this.stopChildDelegationStream();
      return;
    }
    if (this.childDelegationStreamStageId === childStageId && this.childDelegationStreamAbort && !this.childDelegationStreamAbort.signal.aborted) {
      return;
    }
    this.stopChildDelegationStream();
    const abort = new AbortController();
    this.childDelegationStreamAbort = abort;
    this.childDelegationStreamStageId = childStageId;
    const delegationId = active.delegationId;
    const onLifetimeAbort = () => abort.abort();
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    const min = this.timing.minRetryMs ?? 500;
    const max = this.timing.maxRetryMs ?? 10_000;
    void (async () => {
      let delay = min;
      try {
        while (!abort.signal.aborted && !this.lifetime.signal.aborted) {
          try {
            await streamSessionEvents(this.client.baseUrl, this.client.token, childStageId, {
              onOpen: () => { delay = min; },
              onSnapshot: ({ item: incoming }) => {
                if (abort.signal.aborted) return;
                this.updateDelegationTab(delegationId, tab => {
                  // 子会话透视没有分页按钮：SSE 快照只带最近 N 轮时保留早先已加载的历史轮次，避免截断复检历史
                  const prevItem = tab.item;
                  const mergedItem = prevItem && prevItem.stage.attempts === incoming.stage.attempts && prevItem.session.rounds.length > incoming.session.rounds.length
                    ? {
                      ...incoming,
                      session: {
                        ...incoming.session,
                        rounds: mergeSessionRoundsByNumber(prevItem.session.rounds, incoming.session.rounds),
                      },
                    }
                    : incoming;
                  return { ...tab, item: mergedItem, loading: false, error: undefined };
                });
              },
              onPatch: (patch: SessionStreamPatch) => {
                if (abort.signal.aborted) return;
                let needsResync = false;
                this.updateDelegationTab(delegationId, tab => {
                  if (!tab.item || tab.item.stage.attempts !== patch.attempt) {
                    needsResync = true;
                    return tab;
                  }
                  const updated = applySessionStreamPatch(tab.item, patch);
                  if (!updated) {
                    needsResync = true;
                    return tab;
                  }
                  return { ...tab, item: updated, loading: false };
                }, { deferRender: true });
                if (needsResync) {
                  void this.client.delegationDetail(delegationId).then(detail => {
                    if (abort.signal.aborted) return;
                    this.updateDelegationTab(delegationId, tab => ({
                      ...tab,
                      delegation: detail.delegation, attempts: detail.attempts, controls: detail.controls, chainSummary: detail.chainSummary,
                      item: { workItem: detail.workItem, stage: detail.stage, session: detail.session },
                      loading: false,
                      error: undefined,
                    }));
                  }).catch(() => undefined);
                }
              },
              onClosed: () => {
                if (!abort.signal.aborted) {
                  abort.abort();
                  void this.refresh();
                }
              },
            }, abort.signal, { limit: SESSION_ROUNDS_PER_PAGE });
            if (abort.signal.aborted || this.lifetime.signal.aborted) return;
            throw new Error('子会话增量流已断开');
          } catch (error) {
            if (abort.signal.aborted || this.lifetime.signal.aborted) return;
            if (error instanceof AuthError) { this.onSignOut(error.message); return; }
            if (error instanceof StreamUnsupportedError) { this.sessionStreamUnsupported = true; return; }
            if (error instanceof StreamGoneError) { this.goneStreamStages.add(childStageId); return; }
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, delay);
              abort.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
            });
            delay = Math.min(max, delay * 2);
          }
        }
      } finally {
        this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
        if (this.childDelegationStreamAbort === abort) {
          this.childDelegationStreamAbort = undefined;
          this.childDelegationStreamStageId = undefined;
        }
      }
    })();
  }

  /** 使用视口固定定位锚定协作策略气泡，避免被分屏面板或窄窗口的 overflow:hidden 裁切 */
  private positionCollabPopover(scope: 'new' | 'session'): void {
    const popover = this.root.querySelector<HTMLElement>(`[data-collab-popover="${scope}"]`);
    if (!popover) return;
    const anchor = this.root.querySelector<HTMLElement>(`[data-collab-open-popover="${scope}"]`)
      ?? this.root.querySelector<HTMLElement>(`[data-collab-control="${scope}"]`);
    const composer = anchor?.closest<HTMLElement>('.cockpit-composer') ?? popover.closest<HTMLElement>('.cockpit-composer');
    if (composer) this.observeComposerForPopovers(composer);
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const anchorRect = anchor?.getBoundingClientRect();
    if (!anchorRect || anchorRect.width <= 0 || vw <= 0 || vh <= 0) {
      popover.classList.remove('is-fixed-pos');
      return;
    }
    const pad = 12;
    const preferredWidth = popover.classList.contains('cv-popover') ? 424 : vw <= 680 ? 328 : 384;
    const width = Math.min(preferredWidth, Math.max(240, vw - pad * 2));
    const left = Math.max(pad, Math.min(anchorRect.left, vw - width - pad));
    const bottom = Math.max(pad, vh - anchorRect.top + 8);
    const maxHeight = Math.min(popover.classList.contains('cv-popover') ? 660 : 560, Math.max(180, anchorRect.top - pad * 2));
    popover.classList.add('is-fixed-pos');
    popover.style.width = `${Math.round(width)}px`;
    popover.style.maxHeight = `${Math.round(maxHeight)}px`;
    applyFixedViewportCoords(popover, { left, bottom }, { width: vw, height: vh });
  }

  /** B+C 融合：打开或切换右侧分屏工作台内的「协作链路」总览标签页 */
  openCollabTimelineTab(): void {
    const parent = this.current;
    if (!parent) return;
    const id = collabTimelineTabId();
    const active = activeWorkbenchTab(this.workbench);
    if (this.workbench.open && active?.kind === 'collab_timeline' && active.id === id) {
      this.setWorkbenchState(closeWorkbenchTab(this.workbench, id));
      return;
    }
    const tab: WorkbenchCollabTimelineTab = {
      kind: 'collab_timeline',
      id,
      parentWorkItemId: parent.workItem.id,
    };
    this.setWorkbenchState(upsertWorkbenchTab(this.workbench, tab));
  }

  private renderCollabTimelineWorkbench(drawer: HTMLElement): void {
    const item = this.current;
    if (!item) return;
    const agents = agentsForProject(this.data?.agents ?? [], item.workItem.projectId);
    const effectiveAgents = agents.length ? agents : (this.data?.agents ?? []);
    const parentAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const collab = item.session.collaboration;
    const structuralKey = JSON.stringify([
      item.workItem.id,
      parentAgentId ?? '',
      this.busy || !this.online,
      collab?.policy,
      collab?.envReady ?? null,
      collab?.pendingRestartNotice ?? '',
      collab?.activeChainUsed ?? 0,
      collab?.activeChainLimit ?? 0,
      effectiveAgents.map(a => [a.id, a.name, a.engine]),
      (collab?.delegations ?? []).map(d => [d.id, d.task?.revision, d.deliveredToParent, d.parentAttempt, d.parentRoundNumber, d.chainId, d.chainSeq, d.status, d.title, d.targetAgentId, d.execution, d.faultKind, d.targetModel ?? '', d.targetEffort ?? '', d.mode, d.continuedFromRun, d.changedFilesCount, d.readonlyBreachFiles?.join(',') ?? '', d.livePreview ?? '', d.conclusion ?? '', d.error ?? '', d.startedAt ?? '', d.finishedAt ?? '']),
    ]);
    if (!drawer.querySelector('[data-wb-collab-timeline]') || drawer.dataset.collabTimelineKey !== structuralKey) {
      const prevScrollTop = drawer.querySelector<HTMLElement>('.wb-tl-scroll')?.scrollTop ?? 0;
      const html = collaborationTimelineWorkbenchHtml({
        collab,
        agents: effectiveAgents,
        parentAgentId,
        parentRoundsCount: item.session.history?.totalRounds ?? item.session.rounds.length,
        busy: this.busy || !this.online,
      });
      drawer.dataset.collabTimelineKey = structuralKey;
      drawer.innerHTML = html;
      const nextScroll = drawer.querySelector<HTMLElement>('.wb-tl-scroll');
      if (nextScroll && prevScrollTop > 0) nextScroll.scrollTop = prevScrollTop;
    }
  }

  private openNativeSubagentTab(subagentId: string): void {
    const parent = this.current;
    const sub = parent?.session.nativeSubagents?.find(s => s.id === subagentId);
    if (!parent || !sub) return;
    const tab: WorkbenchNativeSubagentTab = {
      kind: 'native_subagent',
      id: nativeSubagentTabId(sub.id),
      subagentId: sub.id,
      parentWorkItemId: parent.workItem.id,
      engine: sub.engine,
      role: sub.role,
      title: sub.title,
    };
    this.setWorkbenchState(upsertWorkbenchTab(this.workbench, tab));
  }

  private renderNativeSubagentWorkbench(drawer: HTMLElement, tab: WorkbenchNativeSubagentTab): void {
    const item = this.current;
    const sub = item?.session.nativeSubagents?.find(s => s.id === tab.subagentId);
    if (!sub) {
      drawer.innerHTML = '<div class="wb-dlg-shell"><p class="wb-native-sub-empty">未找到该原生子智能体记录。</p></div>';
      drawer.dataset.nativeSubHtml = '';
      return;
    }
    const html = nativeSubagentWorkbenchHtml(sub);
    const curPanel = drawer.querySelector<HTMLElement>('[data-wb-native-subagent]');
    if (curPanel?.dataset.wbNativeSubagent !== tab.subagentId || drawer.dataset.nativeSubHtml !== html) {
      drawer.dataset.nativeSubHtml = html;
      drawer.innerHTML = html;
    }
  }

  private buildSessionCollabPolicy(
    item: CockpitItem,
    overrides: Partial<Omit<SessionCollaborationPolicy, 'reviewers' | 'allowedAgentIds' | 'returnAfterTurn'>> & {
      reviewers?: CollaborationReviewerSpec[] | null;
      allowedAgentIds?: string[] | null;
      returnAfterTurn?: CollaborationReturnTarget | null;
    },
  ): { policy: SessionCollaborationPolicy; patch: StageCollaborationPatch } {
    const prev = item.session.collaboration?.policy;
    const prevEnabled = Boolean(prev?.enabled);
    const prevStrategy = normalizeCollaborationStrategyUi(prev?.strategy);
    const nextEnabled = overrides.enabled !== undefined ? overrides.enabled : prevEnabled;
    const nextStrategy = overrides.strategy !== undefined ? normalizeCollaborationStrategyUi(overrides.strategy) : prevStrategy;
    const hasScopedStrategy = nextEnabled && nextStrategy !== 'auto';
    const hadScopedStrategy = prevEnabled && prevStrategy !== 'auto';
    const nextStrategyScope: CollaborationStrategyScope | undefined = !hasScopedStrategy
      ? undefined
      : overrides.strategyScope !== undefined
        ? overrides.strategyScope
        : hadScopedStrategy && prev?.strategyScope
          ? prev.strategyScope
          : 'turn';
    const nextReturnAfterTurn: CollaborationReturnTarget | undefined = !hasScopedStrategy || nextStrategyScope !== 'turn'
      ? undefined
      : overrides.returnAfterTurn !== undefined
        ? (overrides.returnAfterTurn ?? undefined)
        : prev?.strategyScope === 'turn' && prev.returnAfterTurn
          ? prev.returnAfterTurn
          : { enabled: prevEnabled, strategy: 'auto' };
    const nextReviewers = overrides.reviewers === null
      ? undefined
      : overrides.reviewers !== undefined
        ? overrides.reviewers
        : prev?.reviewers;
    const nextAllowed = overrides.allowedAgentIds === null
      ? undefined
      : overrides.allowedAgentIds !== undefined
        ? overrides.allowedAgentIds
        : prev?.allowedAgentIds;
    const nextMaxPerChain = overrides.maxDelegationsPerChain ?? prev?.maxDelegationsPerChain ?? 6;
    const strategySwitchedOn = hasScopedStrategy
      && (!prevEnabled || prevStrategy !== nextStrategy || prev?.strategyScope !== nextStrategyScope);
    const nextStrategyActivatedAt = !hasScopedStrategy
      ? undefined
      : strategySwitchedOn
        ? new Date().toISOString()
        : prev?.strategyActivatedAt;
    const policy: SessionCollaborationPolicy = {
      enabled: nextEnabled,
      strategy: nextStrategy,
      ...(nextStrategyScope ? { strategyScope: nextStrategyScope } : {}),
      ...(nextReturnAfterTurn ? { returnAfterTurn: nextReturnAfterTurn } : {}),
      ...(nextReviewers?.length ? { reviewers: nextReviewers } : {}),
      ...(nextStrategyActivatedAt ? { strategyActivatedAt: nextStrategyActivatedAt } : {}),
      ...(nextAllowed?.length ? { allowedAgentIds: nextAllowed } : {}),
      maxDelegationsPerChain: nextMaxPerChain,
      maxParallelReadonly: prev?.maxParallelReadonly ?? 3,
      maxDepth: 1,
      longRunRemindMinutes: prev?.longRunRemindMinutes ?? 30,
    };
    const patch: StageCollaborationPatch = {
      ...(overrides.enabled !== undefined ? { enabled: policy.enabled } : {}),
      ...(overrides.strategy !== undefined ? { strategy: policy.strategy } : {}),
      ...(overrides.strategyScope !== undefined ? { strategyScope: overrides.strategyScope } : {}),
      ...(overrides.returnAfterTurn !== undefined ? { returnAfterTurn: overrides.returnAfterTurn } : {}),
      ...(overrides.reviewers !== undefined ? { reviewers: policy.reviewers?.length ? policy.reviewers : null } : {}),
      ...(overrides.allowedAgentIds !== undefined ? { allowedAgentIds: policy.allowedAgentIds?.length ? policy.allowedAgentIds : null } : {}),
      ...(overrides.maxDelegationsPerChain !== undefined ? { maxDelegationsPerChain: policy.maxDelegationsPerChain } : {}),
    };
    return { policy, patch };
  }

  /** 比较全部可变策略字段（仅允许 strategyActivatedAt 存在性一致但毫秒略有差异，避免把本地乐观回显误判为冲突） */
  private collabPolicyFieldsEqual(a?: SessionCollaborationPolicy, b?: SessionCollaborationPolicy): boolean {
    if (!a || !b) return false;
    const aStrategy = normalizeCollaborationStrategyUi(a.strategy);
    const bStrategy = normalizeCollaborationStrategyUi(b.strategy);
    const aScope = a.enabled && aStrategy !== 'auto' ? normalizeCollaborationStrategyScopeUi(a.strategyScope, 'turn') : '';
    const bScope = b.enabled && bStrategy !== 'auto' ? normalizeCollaborationStrategyScopeUi(b.strategyScope, 'turn') : '';
    return Boolean(a.enabled) === Boolean(b.enabled)
      && aStrategy === bStrategy
      && aScope === bScope
      && (a.maxDelegationsPerChain ?? 6) === (b.maxDelegationsPerChain ?? 6)
      && (a.maxParallelReadonly ?? 3) === (b.maxParallelReadonly ?? 3)
      && (a.longRunRemindMinutes ?? 30) === (b.longRunRemindMinutes ?? 30)
      && Boolean(a.strategyActivatedAt) === Boolean(b.strategyActivatedAt)
      && JSON.stringify(a.reviewers ?? []) === JSON.stringify(b.reviewers ?? [])
      && JSON.stringify(a.allowedAgentIds ?? []) === JSON.stringify(b.allowedAgentIds ?? []);
  }

  /** 在途 PATCH 期间若检测到其他标签页并发改了策略，队列排空后通过单阶段只读接口对账（不拉整份 /api/v1/cockpit；发起期间若有更新的权威策略事件则丢弃旧对账结果） */
  private reconcileStageCollaboration(stageId: string, workItemId: string, expectedSeq: number): void {
    const verAtStart = this.collabStageVersion.get(stageId) ?? 0;
    void this.client.stageDelegations(stageId).then(res => {
      if (this.lifetime.signal.aborted) return;
      if (
        (this.collabStageVersion.get(stageId) ?? 0) !== verAtStart
        || expectedSeq !== this.collabLatestSeq.get(stageId)
        || this.collabPatchInFlight.has(stageId)
      ) {
        return;
      }
      const target = this.data?.items.find(candidate => candidate.workItem.id === workItemId && candidate.stage.id === stageId);
      if (target && res?.collaboration) {
        target.session = {
          ...target.session,
          collaboration: this.mergeCollabPolicyUpdate(target.session.collaboration, res.collaboration),
        };
        this.collabStageVersion.set(stageId, (this.collabStageVersion.get(stageId) ?? 0) + 1);
        this.sessionLru?.set(target);
        if (this.current?.workItem.id === workItemId) this.renderSession(target);
      }
    }).catch(() => { /* 轻量对账失败时交由后续 SSE/轮询兜底 */ });
  }

  /**
   * 合并策略配置更新（来自 PATCH 回包或 collaborationOnly SSE 事件）：
   * 仅更新策略/就绪态/上限等配置字段，保留当前本地可能更新鲜的运行态委派列表与审批状态。
   */
  private mergeCollabPolicyUpdate(
    current: SessionCollaborationState | undefined,
    incoming: Pick<SessionCollaborationState, 'policy'> & Partial<SessionCollaborationState>,
  ): SessionCollaborationState {
    if (!current) {
      return {
        policy: incoming.policy,
        ...(incoming.activeChainId !== undefined ? { activeChainId: incoming.activeChainId } : {}),
        activeChainUsed: incoming.activeChainUsed ?? 0,
        activeChainLimit: incoming.activeChainLimit ?? incoming.policy.maxDelegationsPerChain,
        waitingForDelegations: incoming.waitingForDelegations ?? false,
        autoResumePaused: incoming.autoResumePaused ?? false,
        ...(incoming.blockedReason !== undefined ? { blockedReason: incoming.blockedReason } : {}),
        ...(incoming.blockedDetail !== undefined ? { blockedDetail: incoming.blockedDetail } : {}),
        ...(incoming.envReady !== undefined ? { envReady: incoming.envReady } : {}),
        ...(incoming.pendingRestartNotice !== undefined ? { pendingRestartNotice: incoming.pendingRestartNotice } : {}),
        delegations: incoming.delegations ?? [],
        ...(incoming.pendingApprovals !== undefined ? { pendingApprovals: incoming.pendingApprovals } : {}),
      };
    }
    const next: SessionCollaborationState = {
      ...current,
      policy: incoming.policy,
      activeChainLimit: Math.max(current.activeChainUsed, incoming.policy.maxDelegationsPerChain),
    };
    if (incoming.envReady !== undefined) next.envReady = incoming.envReady;
    if (incoming.pendingRestartNotice !== undefined) next.pendingRestartNotice = incoming.pendingRestartNotice;
    else if (incoming.envReady === true) delete next.pendingRestartNotice;
    return next;
  }

  /**
   * 0ms 乐观更新已开启会话的协作策略：
   * - 绝不设全局 `this.busy = true`（不把整个页面置灰、不销毁重建气泡与下拉框）；
   * - 按 stageId 独立追踪最新序号、版本号与策略基线：防跨会话丢回包、防旧 GET 倒灌、失败即时回滚且不覆盖实时委派运行态；
   * - 仅发送用户实际改动的增量字段，串行合并连点，服务端事务内原子合并，避免多标签页互相覆盖无关字段。
   */
  private mutateSessionCollabPolicy(
    item: CockpitItem,
    overrides: Parameters<CockpitApp['buildSessionCollabPolicy']>[1],
  ): void {
    if (!this.online) return;
    const stageId = item.stage.id;
    const workItemId = item.workItem.id;
    const { policy: nextPolicy, patch } = this.buildSessionCollabPolicy(item, overrides);
    if (!Object.keys(patch).length) return;
    const seq = ++this.collabRequestSeq;
    this.collabLatestSeq.set(stageId, seq);
    this.collabStageVersion.set(stageId, (this.collabStageVersion.get(stageId) ?? 0) + 1);
    const prevCollab = item.session.collaboration;
    if (!this.lastConfirmedCollabPolicy.has(stageId)) {
      this.lastConfirmedCollabPolicy.set(stageId, {
        hadCollab: prevCollab !== undefined,
        ...(prevCollab ? {
          policy: prevCollab.policy,
          envReady: prevCollab.envReady,
          pendingRestartNotice: prevCollab.pendingRestartNotice,
        } : {}),
      });
    }
    this.recentConfirmedCollab.delete(stageId);
    const optimisticCollab = this.mergeCollabPolicyUpdate(prevCollab, { policy: nextPolicy });
    item.session = { ...item.session, collaboration: optimisticCollab };
    this.sessionLru?.set(item);
    this.pendingCollabLocks.set(stageId, { seq, policy: nextPolicy });
    this.error = '';
    this.renderSession(item);
    this.enqueueCollabPatch(stageId, workItemId, seq, patch);
  }

  private enqueueCollabPatch(stageId: string, workItemId: string, seq: number, patch: StageCollaborationPatch): void {
    if (this.collabPatchInFlight.has(stageId)) {
      const prevQueued = this.collabPatchQueued.get(stageId);
      const mergedPatch: StageCollaborationPatch = prevQueued ? { ...prevQueued.patch, ...patch } : patch;
      this.collabPatchQueued.set(stageId, { workItemId, seq, patch: mergedPatch });
      return;
    }
    const knownLegacyCore = this.isLegacyCollabCore();
    const initialPatch = knownLegacyCore ? stripLegacyCollabV2Fields(patch) : patch;
    if (knownLegacyCore && !Object.keys(initialPatch).length) {
      if (this.pendingCollabLocks.get(stageId)?.seq === seq) this.pendingCollabLocks.delete(stageId);
      this.lastConfirmedCollabPolicy.delete(stageId);
      return;
    }
    this.collabPatchInFlight.add(stageId);
    const reqAbort = new AbortController();
    const onLifetimeAbort = () => reqAbort.abort();
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    const timeoutId = setTimeout(() => reqAbort.abort(new Error('协作配置保存超时')), 15_000);
    const sendPatchWithFallback = async () => {
      try {
        return await this.client.patchStageCollaboration(stageId, initialPatch, reqAbort.signal);
      } catch (err) {
        if (!knownLegacyCore && !reqAbort.signal.aborted && isLegacyCollabPatchError(err, patch)) {
          this.legacyCollabFallbackHit = true;
          this.renderRailState();
          this.renderCoreSyncBanner();
          const legacyPatch = stripLegacyCollabV2Fields(patch);
          if (!Object.keys(legacyPatch).length) return undefined;
          return await this.client.patchStageCollaboration(stageId, legacyPatch, reqAbort.signal);
        }
        throw err;
      }
    };
    const baselinePolicyBeforeConfirm = this.lastConfirmedCollabPolicy.get(stageId)?.policy;
    void sendPatchWithFallback().then(res => {
      clearTimeout(timeoutId);
      this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      if (this.lifetime.signal.aborted) return;
      if (res?.collaboration) {
        this.lastConfirmedCollabPolicy.set(stageId, {
          hadCollab: true,
          policy: res.collaboration.policy,
          envReady: res.collaboration.envReady,
          pendingRestartNotice: res.collaboration.pendingRestartNotice,
        });
        this.recentConfirmedCollab.set(stageId, {
          baseline: baselinePolicyBeforeConfirm,
          confirmed: res.collaboration.policy,
          confirmedAt: Date.now(),
        });
        this.collabStageVersion.set(stageId, (this.collabStageVersion.get(stageId) ?? 0) + 1);
      }
      const queued = this.collabPatchQueued.get(stageId);
      if (queued) {
        this.collabPatchQueued.delete(stageId);
        this.collabPatchInFlight.delete(stageId);
        this.enqueueCollabPatch(stageId, queued.workItemId, queued.seq, queued.patch);
        return;
      }
      this.collabPatchInFlight.delete(stageId);
      if (this.pendingCollabLocks.get(stageId)?.seq === seq) {
        this.pendingCollabLocks.delete(stageId);
      }
      this.lastConfirmedCollabPolicy.delete(stageId);
      if (seq !== this.collabLatestSeq.get(stageId)) return;
      const needsReconcile = this.collabNeedsReconcile.delete(stageId);
      const target = this.data?.items.find(candidate => candidate.workItem.id === workItemId && candidate.stage.id === stageId);
      if (target && res?.collaboration) {
        target.session = {
          ...target.session,
          collaboration: this.mergeCollabPolicyUpdate(target.session.collaboration, res.collaboration),
        };
        this.sessionLru?.set(target);
        if (this.current?.workItem.id === workItemId) this.renderSession(target);
      }
      if (needsReconcile) this.reconcileStageCollaboration(stageId, workItemId, seq);
    }).catch(error => {
      clearTimeout(timeoutId);
      this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      this.collabPatchInFlight.delete(stageId);
      if (this.lifetime.signal.aborted) return;
      const queued = this.collabPatchQueued.get(stageId);
      if (queued) {
        this.collabPatchQueued.delete(stageId);
        this.enqueueCollabPatch(stageId, queued.workItemId, queued.seq, { ...patch, ...queued.patch });
        return;
      }
      if (this.pendingCollabLocks.get(stageId)?.seq === seq) {
        this.pendingCollabLocks.delete(stageId);
      }
      this.collabNeedsReconcile.delete(stageId);
      const baseline = this.lastConfirmedCollabPolicy.get(stageId);
      this.lastConfirmedCollabPolicy.delete(stageId);
      this.collabStageVersion.set(stageId, (this.collabStageVersion.get(stageId) ?? 0) + 1);
      this.error = error instanceof Error ? error.message : String(error);
      if (baseline && seq === this.collabLatestSeq.get(stageId)) {
        const target = this.data?.items.find(candidate => candidate.workItem.id === workItemId && candidate.stage.id === stageId);
        if (target) {
          const liveDelegations = target.session.collaboration?.delegations ?? [];
          if (baseline.hadCollab && baseline.policy) {
            target.session = {
              ...target.session,
              collaboration: this.mergeCollabPolicyUpdate(target.session.collaboration, {
                policy: baseline.policy,
                envReady: baseline.envReady,
                pendingRestartNotice: baseline.pendingRestartNotice,
              }),
            };
          } else if (liveDelegations.length > 0 && target.session.collaboration) {
            target.session = {
              ...target.session,
              collaboration: this.mergeCollabPolicyUpdate(target.session.collaboration, {
                policy: {
                  enabled: false,
                  strategy: 'auto',
                  maxDelegationsPerChain: 6,
                  maxParallelReadonly: 3,
                  maxDepth: 1,
                  longRunRemindMinutes: 30,
                },
              }),
            };
          } else {
            const { collaboration: _drop, ...restSession } = target.session;
            target.session = restSession;
          }
          this.sessionLru?.set(target);
        }
      }
      if (this.current?.workItem.id === workItemId) this.renderSession(this.current);
      void this.refresh();
    });
  }

  /** B+C / CD2-02：统一更新协作策略或指定评审位（默认仅本轮，可显式切换持续每轮），支持新建页与已开启会话 0ms 热切换 */
  private async ensureCollabPresetsLoaded(): Promise<void> {
    if (this.collabPresetsLoaded || !this.online || typeof this.client.listCollaborationPresets !== 'function') return;
    this.collabPresetsLoaded = true;
    try {
      const res = await this.client.listCollaborationPresets();
      this.collaborationPresets = res.presets ?? [];
      if (this.collabPopoverScope === 'new') this.syncNewCollabControl();
      else if (this.collabPopoverScope === 'session' && this.current) this.renderSession(this.current);
      if (this.collabPanel) this.refreshPanel(this.collabPanel);
    } catch {
      this.collabPresetsLoaded = false;
    }
  }

  private applyCollabPreset(scope: 'new' | 'session', presetId: string): void {
    const preset = this.collaborationPresets.find(p => p.id === presetId);
    if (!preset) return;
    const agents = scope === 'new'
      ? this.newAgents()
      : (this.current ? agentsForProject(this.data?.agents ?? [], this.current.workItem.projectId) : []);
    const parentAgentId = scope === 'new'
      ? this.newAgent
      : (this.current?.stage.agentId ?? this.current?.workItem.requestedAgents?.develop);
    const resolvedReviewers: CollaborationReviewerSpec[] = [];
    for (const slot of preset.slots) {
      const matched = (slot.agentId ? agents.find(a => a.id === slot.agentId) : undefined)
        ?? agents.find(a => a.engine === slot.engine && a.id !== parentAgentId)
        ?? agents.find(a => a.engine === slot.engine);
      if (!matched) continue;
      resolvedReviewers.push({
        agentId: matched.id,
        ...(slot.model ? { model: slot.model } : {}),
        ...(slot.effort ? { effort: slot.effort } : {}),
        ...(slot.role ? { focus: slot.role } : {}),
      });
    }
    const strategy = normalizeCollaborationStrategyUi(preset.strategy);
    const nextScope: CollaborationStrategyScope = preset.defaultScope === 'session' ? 'session' : 'turn';
    if (scope === 'new') {
      this.newCollabEnabled = true;
      this.newCollabStrategy = strategy;
      this.newCollabStrategyScope = nextScope;
      this.newCollabReviewers = resolvedReviewers.length
        ? resolvedReviewers
        : resolveEffectiveReviewers(agents, this.newAgent, strategy, this.newCollabReviewers);
      this.collabFocusedReviewerSlot = strategy === 'dual_review' ? 0 : null;
      this.syncNewCollabControl();
      return;
    }
    const item = this.current;
    if (!item) return;
    const reviewers = resolvedReviewers.length
      ? resolvedReviewers
      : resolveEffectiveReviewers(agents, parentAgentId, strategy, item.session.collaboration?.policy?.reviewers);
    this.collabFocusedReviewerSlot = strategy === 'dual_review' ? 0 : null;
    this.mutateSessionCollabPolicy(item, {
      enabled: true,
      strategy,
      strategyScope: nextScope,
      ...(reviewers.length ? { reviewers } : {}),
    });
  }

  private updateCollabStrategy(
    scope: 'new' | 'session',
    strategy: CollaborationStrategy,
    explicitStrategyScope?: CollaborationStrategyScope,
  ): void {
    if (scope === 'new') {
      const agents = this.newAgents();
      const prevEnabled = this.newCollabEnabled;
      const prevStrategy = this.newCollabStrategy;
      this.newCollabEnabled = true;
      this.newCollabStrategy = strategy;
      if (strategy === 'auto') {
        this.newCollabStrategyScope = 'turn';
        this.newCollabReturnAfterTurn = undefined;
      } else {
        const nextScope: CollaborationStrategyScope = explicitStrategyScope
          ?? (prevEnabled && prevStrategy !== 'auto' ? this.newCollabStrategyScope : 'turn');
        this.newCollabStrategyScope = nextScope;
        this.newCollabReturnAfterTurn = nextScope === 'turn'
          ? (this.newCollabReturnAfterTurn ?? { enabled: prevEnabled, strategy: 'auto' })
          : undefined;
      }
      this.newCollabReviewers = strategy === 'auto'
        ? this.newCollabReviewers
        : resolveEffectiveReviewers(agents, this.newAgent, strategy, this.newCollabReviewers);
      this.collabFocusedReviewerSlot = strategy === 'dual_review' ? 0 : null;
      this.syncNewCollabControl();
      return;
    }
    const item = this.current;
    if (!item) return;
    const agents = agentsForProject(this.data?.agents ?? [], item.workItem.projectId);
    const parentAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const prevPolicy = item.session.collaboration?.policy;
    const existingReviewers = prevPolicy?.reviewers;
    const nextReviewers = strategy === 'auto'
      ? existingReviewers
      : resolveEffectiveReviewers(agents, parentAgentId, strategy, existingReviewers);
    const nextScope: CollaborationStrategyScope | undefined = strategy === 'auto'
      ? undefined
      : explicitStrategyScope
        ?? (prevPolicy?.enabled && normalizeCollaborationStrategyUi(prevPolicy.strategy) !== 'auto' && prevPolicy.strategyScope
          ? prevPolicy.strategyScope
          : 'turn');
    this.collabFocusedReviewerSlot = strategy === 'dual_review' ? 0 : null;
    this.mutateSessionCollabPolicy(item, {
      enabled: true,
      strategy,
      ...(nextScope ? { strategyScope: nextScope } : {}),
      ...(nextReviewers?.length ? { reviewers: nextReviewers } : {}),
    });
  }

  private updateCollabStrategyScope(scope: 'new' | 'session', nextStrategyScope: CollaborationStrategyScope): void {
    if (this.isLegacyCollabCore()) return;
    if (scope === 'new') {
      if (!this.newCollabEnabled || this.newCollabStrategy === 'auto') return;
      this.newCollabStrategyScope = nextStrategyScope;
      this.newCollabReturnAfterTurn = nextStrategyScope === 'turn'
        ? (this.newCollabReturnAfterTurn ?? { enabled: true, strategy: 'auto' })
        : undefined;
      this.syncNewCollabControl();
      return;
    }
    const item = this.current;
    if (!item) return;
    const prev = item.session.collaboration?.policy;
    if (!prev?.enabled || normalizeCollaborationStrategyUi(prev.strategy) === 'auto') return;
    this.mutateSessionCollabPolicy(item, { strategyScope: nextStrategyScope });
  }

  private clearCollabTurnOverride(scope: 'new' | 'session'): void {
    if (scope === 'new') {
      const target = this.newCollabReturnAfterTurn ?? { enabled: true, strategy: 'auto' as CollaborationStrategy };
      this.newCollabEnabled = target.enabled;
      this.newCollabStrategy = target.enabled ? target.strategy : 'auto';
      this.newCollabStrategyScope = 'turn';
      this.newCollabReturnAfterTurn = undefined;
      this.collabFocusedReviewerSlot = null;
      this.syncNewCollabControl();
      return;
    }
    const item = this.current;
    if (!item) return;
    const prev = item.session.collaboration?.policy;
    const target = prev?.returnAfterTurn ?? { enabled: true, strategy: 'auto' as CollaborationStrategy };
    this.collabFocusedReviewerSlot = null;
    this.mutateSessionCollabPolicy(item, {
      enabled: target.enabled,
      strategy: target.enabled ? target.strategy : 'auto',
    });
  }

  private updateCollabReviewerSlot(
    scope: 'new' | 'session',
    slotIndex: number,
    updater: (prev: CollaborationReviewerSpec, agents: readonly CockpitAgent[]) => CollaborationReviewerSpec,
  ): void {
    if (scope === 'new') {
      const agents = this.newAgents();
      const strategy = this.newCollabStrategy === 'auto' ? 'verify' : this.newCollabStrategy;
      const resolved = resolveEffectiveReviewers(agents, this.newAgent, strategy, this.newCollabReviewers);
      if (!resolved[slotIndex]) return;
      const next = resolved.map((spec, idx) => (idx === slotIndex ? updater(spec, agents) : spec));
      this.newCollabEnabled = true;
      this.newCollabStrategy = strategy;
      this.newCollabReviewers = next;
      this.collabFocusedReviewerSlot = strategy === 'dual_review' ? slotIndex : null;
      this.syncNewCollabControl();
      return;
    }
    const item = this.current;
    if (!item) return;
    const agents = agentsForProject(this.data?.agents ?? [], item.workItem.projectId);
    const parentAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
    const rawStrategy = normalizeCollaborationStrategyUi(item.session.collaboration?.policy.strategy);
    const strategy = rawStrategy === 'auto' ? 'verify' : rawStrategy;
    const resolved = resolveEffectiveReviewers(agents, parentAgentId, strategy, item.session.collaboration?.policy.reviewers);
    if (!resolved[slotIndex]) return;
    const next = resolved.map((spec, idx) => (idx === slotIndex ? updater(spec, agents) : spec));
    this.collabFocusedReviewerSlot = strategy === 'dual_review' ? slotIndex : null;
    this.mutateSessionCollabPolicy(item, {
      enabled: true,
      strategy,
      reviewers: next,
    });
  }

  /** 在右侧分屏工作台打开或激活指定协作子任务的透视标签页（支持外部或通知直达调用） */
  async openDelegationTab(delegationId: string, _trigger?: HTMLElement): Promise<void> {
    const parent = this.current;
    if (!parent || !this.online) return;
    const known = parent.session.collaboration?.delegations.find(d => d.id === delegationId);
    const id = delegationTabId(delegationId);
    const existing = this.workbench.tabs.find(t => t.kind === 'delegation' && t.id === id) as WorkbenchDelegationTab | undefined;
    const knownAgentName = known ? this.agentName(known.targetAgentId) : undefined;
    const seedTab: WorkbenchDelegationTab = existing
      ? {
        ...existing,
        ...(known ? { delegation: known, title: known.title, targetModel: known.targetModel, targetAgentName: knownAgentName } : {}),
        loading: !existing.item,
      }
      : {
        kind: 'delegation',
        id,
        delegationId,
        childWorkItemId: known?.childWorkItemId ?? '',
        childStageId: known?.childStageId ?? '',
        parentWorkItemId: parent.workItem.id,
        title: known?.title ?? delegationId,
        targetAgentId: known?.targetAgentId ?? '',
        targetAgentName: knownAgentName,
        targetEngine: known?.targetEngine ?? '',
        targetModel: known?.targetModel,
        mode: known?.mode ?? 'readonly',
        delegation: known,
        loading: true,
      };
    this.setWorkbenchState(upsertWorkbenchTab(this.workbench, seedTab));
    const reqId = ++this.delegationRequest;
    try {
      const detail = await this.client.delegationDetail(delegationId);
      if (this.current?.workItem.id !== parent.workItem.id || reqId !== this.delegationRequest) return;
      const stillOpen = this.workbench.tabs.find(t => t.kind === 'delegation' && t.id === id) as WorkbenchDelegationTab | undefined;
      if (!stillOpen) return;
      const existingItem = stillOpen.item;
      const existingLastRound = existingItem?.session.rounds.at(-1);
      const detailLastRound = detail.session.rounds.at(-1);
      const preferStreamedItem = Boolean(
        existingItem && existingItem.stage.id === detail.stage.id
        && (existingItem.stage.attempts > detail.stage.attempts
          || (existingItem.stage.attempts === detail.stage.attempts
            && ((existingLastRound?.number ?? 0) > (detailLastRound?.number ?? 0)
              || ((existingLastRound?.number ?? 0) === (detailLastRound?.number ?? 0)
                && existingItem.session.rounds.length >= detail.session.rounds.length
                && (existingLastRound?.steps.length ?? 0) > (detailLastRound?.steps.length ?? 0))))),
      );
      if (stillOpen.delegation?.task && (stillOpen.delegation.task.revision > (detail.delegation.task?.revision ?? 0))) return;
      const loadedTab: WorkbenchDelegationTab = {
        page: stillOpen.page, detailRevision: detail.delegation.task?.revision,
        kind: 'delegation',
        id,
        delegationId: detail.delegation.id,
        childWorkItemId: detail.delegation.childWorkItemId,
        childStageId: detail.delegation.childStageId,
        parentWorkItemId: detail.delegation.parentWorkItemId,
        title: detail.delegation.title,
        targetAgentId: detail.delegation.targetAgentId,
        targetAgentName: this.agentName(detail.delegation.targetAgentId),
        targetEngine: detail.delegation.targetEngine,
        targetModel: detail.delegation.targetModel,
        mode: detail.delegation.mode,
        delegation: detail.delegation, attempts: detail.attempts, controls: detail.controls, chainSummary: detail.chainSummary,
        item: preferStreamedItem ? existingItem! : { workItem: detail.workItem, stage: detail.stage, session: detail.session },
        loading: false,
      };
      this.updateDelegationTab(delegationId, () => loadedTab);
      if (activeWorkbenchTab(this.workbench)?.id === id) this.syncChildDelegationStream();
    } catch (error) {
      if (this.current?.workItem.id !== parent.workItem.id || reqId !== this.delegationRequest) return;
      this.updateDelegationTab(delegationId, tab => ({ ...tab, loading: false, error: `加载子会话失败：${(error as Error).message}` }));
    }
  }

  /** 在右侧分屏工作台打开指定协作子任务的精确增量 Diff（beforeTree..afterTree） */
  async openDelegationDiffTab(delegationId: string, file?: string, trigger?: HTMLElement): Promise<void> {
    const parent = this.current;
    if (!parent || !this.online) return;
    const known = parent.session.collaboration?.delegations.find(d => d.id === delegationId);
    const request = ++this.diffRequest;
    if (trigger) this.diffTrigger = trigger;
    await this.action(async () => {
      let response: LocalDiffResponse;
      try { response = await this.client.delegationDiff(delegationId, file); }
      catch (error) { response = { rounds: [], reason: `读取子任务改动失败：${(error as Error).message}` }; }
      if (this.current?.workItem.id !== parent.workItem.id || request !== this.diffRequest) return;
      const id = delegationDiffTabId(delegationId);
      const existing = this.workbench.tabs.find(c => c.kind === 'diff' && c.id === id) as WorkbenchDiffTab | undefined;
      const tab: WorkbenchDiffTab = {
        kind: 'diff',
        id,
        delegationId,
        delegationTitle: known?.title ?? existing?.delegationTitle,
        response,
        expanded: false,
        loading: false,
        viewMode: existing?.viewMode ?? 'unified',
        filesCollapsed: existing?.filesCollapsed ?? false,
      };
      this.setWorkbenchState(upsertWorkbenchTab(this.workbench, tab));
    });
  }

  private renderDelegationWorkbench(drawer: HTMLElement, tab: WorkbenchDelegationTab): void {
    const agents = this.data?.agents ?? [];
    const childItem = tab.item;
    const worktree = childItem?.session.worktree ?? this.current?.session.worktree;
    const rounds = childItem?.session.rounds ?? [];
    const targetAgent = agents.find(a => a.id === tab.targetAgentId);
    const speaker = agentDisplayName(targetAgent, tab.targetEngine || 'codex');
    const busy = this.busy || !this.online;
    const disabledAttr = busy ? ' disabled' : '';

    const prevShell = drawer.querySelector<HTMLElement>('[data-wb-delegation]');
    const sameDelegation = prevShell?.dataset.wbDelegation === tab.delegationId;
    const existingApprovalsSlot = sameDelegation ? prevShell?.querySelector<HTMLElement>('[data-wb-dlg-approvals-slot]') : null;
    const preservedQuestionDrafts = existingApprovalsSlot ? readAllQuestionDrafts(existingApprovalsSlot) : new Map();
    const preservedRejectionDrafts = new Map<string, string>(
      existingApprovalsSlot
        ? [...existingApprovalsSlot.querySelectorAll<HTMLElement>('[data-approval-card]')].map(card => [
          card.dataset.approvalCard!,
          card.querySelector<HTMLTextAreaElement>('[data-approval-message]')?.value ?? '',
        ])
        : [],
    );

    const faultShownInHeader = Boolean(!tab.error && tab.delegation?.status === 'failed' && tab.delegation.error
      && tab.delegation.faultKind && tab.delegation.faultKind === rounds.at(-1)?.error?.kind);
    const childRoundsCacheKey = JSON.stringify([
      faultShownInHeader,
      tab.delegationId,
      tab.mode,
      speaker,
      worktree ?? '',
      [...this.childOpenSteps].sort(),
      [...this.childOpenGroups].sort(),
      sessionLogKey(rounds, [], this.expandedOutputs),
    ]);
    let roundsHtml: string;
    if (this.delegationRoundsCache?.key === childRoundsCacheKey) {
      roundsHtml = this.delegationRoundsCache.html;
    } else {
      roundsHtml = rounds.map((round, idx) => roundArticleHtml(round, {
        isLatestRound: idx === rounds.length - 1,
        showSpeaker: false,
        roundSpeaker: speaker,
        processOpen: round.state === 'running' || idx === rounds.length - 1,
        expandedOutputs: this.expandedOutputs,
        openSteps: this.childOpenSteps,
        openGroups: this.childOpenGroups,
        closedImageGroups: new Set(),
        expandedUserMsgs: new Set(),
        expandedDiffCards: new Set(),
        showAllDiffCards: new Set(),
        worktree,
        // 只读子任务共用父工作区，绝不把父会话的未提交改动误显示为“子任务已编辑 N 个文件”
        hideRoundDiff: tab.mode === 'readonly',
        faultShownInHeader: idx === rounds.length - 1 && faultShownInHeader,
      })).join('');
      this.delegationRoundsCache = { key: childRoundsCacheKey, html: roundsHtml };
    }

    const renderApprovalCard = (approval: import('../types.js').StageApproval, stageId: string, attempt: number): string => {
      const baseAttrs = `data-approval-id="${esc(approval.id)}" data-child-stage-id="${esc(stageId)}" data-child-attempt="${attempt}"`;
      if (approval.questions?.length) {
        return questionCardHtml(approval, speaker, preservedQuestionDrafts.get(approval.id) ?? new Map(), {
          disabledAttr,
          submitAttrs: `data-dlg-approve="allow" ${baseAttrs}`,
          skipAttrs: `data-dlg-approve="deny" ${baseAttrs}`,
        });
      }
      const noteDraft = preservedRejectionDrafts.get(approval.id) ?? '';
      return `<section class="watch-approval" data-approval-card="${esc(approval.id)}"><p class="watch-approval-title">${esc(engineLabel(tab.targetEngine))} 想用 ${esc(approval.tool)}</p><code>${esc(approval.detail)}</code><label class="sr" for="wb-dlg-approval-msg-${esc(approval.id)}">拒绝说明</label><textarea id="wb-dlg-approval-msg-${esc(approval.id)}" data-approval-message rows="2" maxlength="2000" placeholder="拒绝时说明原因"${disabledAttr}>${esc(noteDraft)}</textarea><div class="plate-actions"><button type="button" class="btn-grease" data-dlg-approve="allow" ${baseAttrs}${disabledAttr}>允许这一次</button><button type="button" class="btn-line" data-dlg-approve="deny" ${baseAttrs}${disabledAttr}>拒绝并说明</button></div></section>`;
    };

    const hydrateChildToolsAndImages = (scrollRoot: HTMLElement) => {
      if (childItem) {
        for (const openTool of scrollRoot.querySelectorAll<HTMLDetailsElement>('details.session-tool[data-step][open]')) {
          const content = openTool.querySelector<HTMLElement>('[data-session-tool-content]');
          const step = childItem.session.rounds.flatMap(r => r.steps).find(c => c.id === openTool.dataset.step);
          if (content && step) {
            content.innerHTML = sessionToolContentHtml(step, this.expandedOutputs, worktree);
            content.dataset.loaded = 'true';
            content.dataset.contentKey = stepContentKey(step, this.expandedOutputs, worktree);
          }
        }
      }
      this.hydrateFileImages(scrollRoot);
    };

    const prevBriefOpen = Boolean(sameDelegation && prevShell?.querySelector<HTMLDetailsElement>('[data-wb-dlg-brief]')?.open);
    const siblingDelegations = this.current?.session.collaboration?.delegations ?? [];
    const parentPermissionMode = this.current?.session.permissionMode;
    const renderOpts = {
      tab,
      agents,
      roundsHtml,
      renderApprovalCard,
      busy,
      outlineOpen: this.wbDlgOutlineOpen,
      siblingDelegations,
      parentPermissionMode,
      worktree,
      briefExpanded: prevBriefOpen,
      inspector: tab.delegation?.task ? {
        policy: this.v3Policy('session'), routes: this.collabPanel?.routes ?? [], error: this.collabPanel?.error,
        loading: this.collabPanel?.loading, intervening: this.collabIntervention?.id === tab.delegationId,
        selected: this.collabIntervention?.id === tab.delegationId ? this.collabIntervention.selected : undefined,
        chainSummary: this.current?.session.collaboration?.activeChainSummary,
      } : undefined,
    };
    const parts = buildDelegationWorkbenchParts(renderOpts);
    const pendingApprovals = tab.item?.session.approvals.filter(a => a.status === 'pending') ?? [];
    const approvalsKey = JSON.stringify([pendingApprovals, busy]);
    const composeKey = contentSignature(parts.footerHtml);
    const outlineKey = contentSignature(parts.outlineHtml);
    const scrollKey = contentSignature(parts.scrollBodyHtml);
    const headKey = JSON.stringify([
      tab.delegationId,
      tab.title,
      tab.mode,
      tab.targetAgentId,
      tab.targetEngine,
      tab.delegation?.status ?? 'running',
      tab.delegation?.targetModel ?? '',
      tab.delegation?.targetEffort ?? '',
      tab.page, tab.delegation?.task?.revision, tab.delegation?.deliveredToParent,
      tab.delegation?.execution,
      tab.delegation?.faultKind,
      tab.delegation?.error,
      tab.error,
      tab.delegation?.continuedFromRun ?? 0,
      tab.delegation?.changedFilesCount ?? 0,
      tab.delegation?.readonlyBreachFiles?.join(',') ?? '',
      tab.delegation?.beforeTree ?? '',
      tab.delegation?.afterTree ?? '',
      tab.delegation?.startedAt ?? '',
      tab.delegation?.finishedAt ?? '',
      contentSignature(tab.delegation?.instruction),
      parentPermissionMode ?? '',
      tab.item?.session.permissionMode ?? '',
      rounds.map(r => [r.number, r.state, contentSignature(r.conclusion?.slice(0, 60))]),
      busy,
      this.wbDlgOutlineOpen,
      agents.map(a => [a.id, a.name]),
    ]);

    const isConversationPage = !tab.delegation?.task || tab.page === 'conversation';
    const currentScrollPage = isConversationPage ? 'conversation' : (tab.page ?? 'history');

    if (!sameDelegation || !prevShell) {
      drawer.innerHTML = delegationWorkbenchHtml(renderOpts);
      const mountedShell = drawer.querySelector<HTMLElement>('[data-wb-delegation]');
      const headSlotMounted = mountedShell?.querySelector<HTMLElement>('[data-wb-dlg-head-slot]');
      const approvalsSlot = mountedShell?.querySelector<HTMLElement>('[data-wb-dlg-approvals-slot]');
      const composeSlot = mountedShell?.querySelector<HTMLElement>('[data-wb-dlg-compose-slot]');
      const scrollSlot = mountedShell?.querySelector<HTMLElement>('[data-wb-dlg-scroll]');
      const outlineSlot = mountedShell?.querySelector<HTMLElement>('[data-wb-dlg-outline-slot]');
      if (headSlotMounted) headSlotMounted.dataset.headKey = headKey;
      if (approvalsSlot) approvalsSlot.dataset.approvalsKey = approvalsKey;
      if (composeSlot) composeSlot.dataset.composeKey = composeKey;
      const childInput = composeSlot?.querySelector<HTMLInputElement>('[data-wb-dlg-input]');
      if (childInput) childInput.value = this.childDrafts.get(tab.delegationId) ?? '';
      if (outlineSlot) outlineSlot.dataset.outlineKey = outlineKey;
      if (scrollSlot) {
        scrollSlot.dataset.scrollKey = scrollKey;
        scrollSlot.dataset.scrollPage = currentScrollPage;
        hydrateChildToolsAndImages(scrollSlot);
        scrollSlot.scrollTop = isConversationPage ? scrollSlot.scrollHeight : 0;
      }
      return;
    }

    prevShell.classList.toggle('has-outline', Boolean(parts.outlineHtml));
    const headSlot = prevShell.querySelector<HTMLElement>('[data-wb-dlg-head-slot]');
    if (headSlot && headSlot.dataset.headKey !== headKey) {
      headSlot.innerHTML = parts.headHtml;
      headSlot.dataset.headKey = headKey;
    }

    const outlineSlot = prevShell.querySelector<HTMLElement>('[data-wb-dlg-outline-slot]');
    if (outlineSlot) {
      outlineSlot.hidden = !parts.outlineHtml;
      if (outlineSlot.dataset.outlineKey !== outlineKey) {
        outlineSlot.innerHTML = parts.outlineHtml;
        outlineSlot.dataset.outlineKey = outlineKey;
      }
    }

    const scrollSlot = prevShell.querySelector<HTMLElement>('[data-wb-dlg-scroll]');
    if (scrollSlot && scrollSlot.dataset.scrollKey !== scrollKey) {
      const compareOpen = scrollSlot.querySelector<HTMLDetailsElement>('[data-cv-compare]')?.open;
      const prevPage = scrollSlot.dataset.scrollPage;
      const pageChanged = prevPage !== currentScrollPage;
      const wasAtBottom = scrollSlot.scrollHeight - scrollSlot.scrollTop - scrollSlot.clientHeight < 36;
      const prevTop = scrollSlot.scrollTop;
      scrollSlot.innerHTML = parts.scrollBodyHtml;
      scrollSlot.dataset.scrollKey = scrollKey;
      scrollSlot.dataset.scrollPage = currentScrollPage;
      hydrateChildToolsAndImages(scrollSlot);
      const compare = scrollSlot.querySelector<HTMLDetailsElement>('[data-cv-compare]');
      if (compare && compareOpen) compare.open = true;
      scrollSlot.scrollTop = pageChanged
        ? (isConversationPage ? scrollSlot.scrollHeight : 0)
        : (isConversationPage && wasAtBottom ? scrollSlot.scrollHeight : prevTop);
    }

    const approvalsSlot = prevShell.querySelector<HTMLElement>('[data-wb-dlg-approvals-slot]');
    if (approvalsSlot && approvalsSlot.dataset.approvalsKey !== approvalsKey) {
      approvalsSlot.innerHTML = parts.approvalsHtml;
      approvalsSlot.dataset.approvalsKey = approvalsKey;
    }

    const composeSlot = prevShell.querySelector<HTMLElement>('[data-wb-dlg-compose-slot]');
    if (composeSlot && composeSlot.dataset.composeKey !== composeKey) {
      const prevInput = composeSlot.querySelector<HTMLInputElement>('[data-wb-dlg-input]');
      const preservedDraft = prevInput?.value ?? this.childDrafts.get(tab.delegationId) ?? '';
      const wasFocused = Boolean(prevInput && document.activeElement === prevInput);
      composeSlot.innerHTML = parts.footerHtml;
      composeSlot.dataset.composeKey = composeKey;
      const nextInput = composeSlot.querySelector<HTMLInputElement>('[data-wb-dlg-input]');
      if (nextInput && preservedDraft) nextInput.value = preservedDraft;
      if (nextInput && wasFocused) nextInput.focus();
    }
  }

  private async decideChildApproval(stageId: string, approvalId: string, decision: 'allow' | 'deny', attempt: number, card?: Element | null): Promise<void> {
    if (!this.online || this.busy) return;
    let answers: Record<string, string[]> | undefined;
    const questionCard = card?.matches('[data-question-card]') ? card : card?.querySelector('[data-question-card]');
    if (decision === 'allow' && questionCard) {
      const parentApproval = this.current?.session.collaboration?.pendingApprovals?.find(a => a.approvalId === approvalId);
      const activeTab = activeWorkbenchTab(this.workbench);
      const tabApproval = activeTab?.kind === 'delegation'
        ? activeTab.item?.session.approvals.find(a => a.id === approvalId)
        : undefined;
      const questions = parentApproval?.questions ?? tabApproval?.questions;
      if (questions?.length) {
        const parsed = readQuestionAnswers(questionCard, questions);
        if (parsed.missing.length) {
          this.error = `请先回答：${parsed.missing.join('、')}`;
          this.render();
          return;
        }
        answers = parsed.answers;
      }
    }
    const message = card?.querySelector<HTMLTextAreaElement>('[data-approval-message]')?.value.trim();
    await this.action(async () => {
      await this.client.decideStageApproval(stageId, approvalId, decision, attempt, decision === 'deny' ? message : undefined, answers);
    });
  }

  private async cancelDelegationAction(delegationId: string): Promise<void> {
    if (!this.online || this.busy) return;
    await this.action(async () => {
      await this.client.cancelDelegation(delegationId, '用户在驾驶舱取消子任务');
    });
  }

  private async reassignDelegationAction(delegationId: string, targetAgentId: string): Promise<void> {
    if (!this.online || this.busy) return;
    await this.action(async () => {
      const res = await this.client.reassignDelegation(delegationId, targetAgentId);
      if (activeWorkbenchTab(this.workbench)?.kind === 'delegation') {
        void this.openDelegationTab(res.delegation.id);
      }
    });
  }

  private closeDiff(): void {
    this.diffRequest++;
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind === 'diff') {
      const next = closeWorkbenchTab(this.workbench, active.id);
      this.setWorkbenchState(next);
      if (!next.open) {
        (this.diffTrigger?.isConnected ? this.diffTrigger : this.root.querySelector<HTMLElement>('[data-session-overview-toggle]'))?.focus();
      }
      return;
    }
    const drawer = this.root.querySelector<HTMLElement>('[data-session-diff]');
    if (!drawer || drawer.hidden) return;
    drawer.hidden = true;
    (this.diffTrigger?.isConnected ? this.diffTrigger : this.root.querySelector<HTMLElement>('[data-session-overview-toggle]'))?.focus();
  }

  /**
   * 加载更早的轮次。插在上方的轮次不会把正在读的内容顶下去：`patchSessionLog` 改动前后按视口顶边的锚点保持位置，
   * 这里不再按改动前的 scrollTop / scrollHeight 补偿（异步取回时那两个值已经过时，用户期间滚动或底部有新输出都会算错）。
   */
  private loadOlderRounds(item: CockpitItem): void {
    const roundKey = `${item.workItem.id}:${item.stage.attempts}`;
    const currentCount = this.visibleRoundCounts.get(roundKey) ?? SESSION_ROUNDS_PER_PAGE;
    const visibleRounds = visibleSessionRounds(item.session.rounds, currentCount);
    if (item.session.history) {
      if (visibleRounds.length < item.session.rounds.length) {
        this.visibleRoundCounts.set(roundKey, currentCount + SESSION_ROUNDS_PER_PAGE);
        this.logKey = ''; this.render();
        return;
      }
      const beforeRound = visibleRounds[0]?.number;
      if (!beforeRound || beforeRound <= 1 || this.historyLoading.has(roundKey)) return;
      this.historyLoading.add(roundKey); this.logKey = ''; this.render();
      void this.client.sessionHistory(item.stage.id, item.stage.attempts, beforeRound, SESSION_ROUNDS_PER_PAGE).then(page => {
        if (this.current?.stage.id !== item.stage.id || this.current.stage.attempts !== item.stage.attempts) return;
        const existing = this.loadedOlderRounds.get(roundKey) ?? [];
        const merged = mergeSessionRoundsByNumber(page.rounds, existing);
        this.setLoadedOlderRounds(roundKey, merged);
        const retainedOlder = this.loadedOlderRounds.get(roundKey) ?? [];
        const currentItem = this.data?.items.find(candidate => candidate.stage.id === item.stage.id && candidate.stage.attempts === item.stage.attempts);
        if (currentItem) {
          const combinedRounds = mergeSessionRoundsByNumber(retainedOlder, currentItem.session.rounds);
          const earliest = combinedRounds[0]?.number;
          currentItem.session = {
            ...currentItem.session,
            rounds: combinedRounds,
            history: {
              totalRounds: Math.max(page.totalRounds, combinedRounds.at(-1)?.number ?? combinedRounds.length),
              hasEarlier: Boolean(page.hasEarlier || (earliest && earliest > 1)),
              ...(earliest && earliest > 1 ? { nextBeforeRound: earliest } : page.nextBeforeRound ? { nextBeforeRound: page.nextBeforeRound } : {}),
            },
          };
          this.sessionLru?.set(currentItem);
        }
        const currentCount = this.visibleRoundCounts.get(roundKey) ?? SESSION_ROUNDS_PER_PAGE;
        this.visibleRoundCounts.set(roundKey, currentCount + SESSION_ROUNDS_PER_PAGE);
        this.error = '';
      }).catch(error => {
        if (this.current?.stage.id === item.stage.id && this.current.stage.attempts === item.stage.attempts) {
          this.error = (error as Error).message;
        }
      }).finally(() => {
        this.historyLoading.delete(roundKey);
        if (this.current?.stage.id !== item.stage.id || this.current.stage.attempts !== item.stage.attempts) return;
        this.logKey = ''; this.render();
      });
      return;
    }
    if (currentCount >= item.session.rounds.length) return;
    this.visibleRoundCounts.set(roundKey, currentCount + SESSION_ROUNDS_PER_PAGE);
    this.logKey = '';
    this.render();
  }

  private async action(work: () => Promise<void>): Promise<void> {
    if (this.busy || !this.online) return;
    this.busy = true; this.error = ''; this.render();
    try { await work(); }
    catch (error) { this.error = (error as Error).message; }
    finally { this.busy = false; await this.refresh(); this.render(); }
  }
  private confirmNewCustomModel(): void {
    const draft = this.newCustomModelDraft.trim();
    if (!draft) { this.cancelNewCustomModel(); return; }
    if (!isValidSessionModelDraft(draft)) {
      this.error = '模型名称不能包含空白或控制字符';
      this.render();
      return;
    }
    this.error = '';
    this.newModel = draft;
    this.newCustomModelOpen = false;
    this.newCustomModelDraft = '';
    const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
    this.reconcileNewEffortForModel(agent, this.newModel);
    this.reconcileNewServiceTierForModel(agent, this.newModel);
    const nextMeta = resolveModelEffortMeta(effectiveAgentModels(agent, this.newModel), this.newModel, this.newEffort);
    this.modelEffortPopover = nextMeta.supported.length > 1 ? 'new' : null;
    this.syncNewModelControl(true);
    this.syncNewServiceTierControl(true);
    if (!this.modelEffortPopover) this.root.querySelector<HTMLButtonElement>('[data-new-model]')?.focus();
  }

  private cancelNewCustomModel(): void {
    this.newCustomModelOpen = false;
    this.newCustomModelDraft = '';
    this.error = '';
    this.syncNewModelControl(true);
    this.root.querySelector<HTMLButtonElement>('[data-new-model]')?.focus();
  }

  private confirmSessionCustomModel(): void {
    if (!this.current) return;
    const item = this.current;
    const draft = this.headerCustomModel.draft.trim();
    if (!draft) { this.cancelSessionCustomModel(); return; }
    if (!isValidSessionModelDraft(draft)) {
      this.error = '模型名称不能包含空白或控制字符';
      this.render();
      return;
    }
    this.headerCustomModel.open = false;
    this.headerCustomModel.draft = '';
    this.commitSessionModel(item, draft);
  }

  private cancelSessionCustomModel(): void {
    this.headerCustomModel.open = false;
    this.headerCustomModel.draft = '';
    this.error = '';
    this.render();
    this.root.querySelector<HTMLButtonElement>('[data-session-model]')?.focus();
  }

  private selectModel(scope: 'new' | 'session', value: string, opts?: { fromSlash?: boolean }): Promise<boolean> {
    const fromSlash = Boolean(opts?.fromSlash);
    if (scope === 'new') {
      if (value === '__custom__') {
        this.modelEffortPopover = 'new';
        this.newCustomModelOpen = true;
        this.newCustomModelDraft = this.newModel !== 'default' ? this.newModel : '';
        this.syncNewModelControl(true);
        this.root.querySelector<HTMLInputElement>('[data-new-model-input]')?.focus();
        return Promise.resolve(false);
      }
      this.newModel = value || 'default';
      this.newCustomModelOpen = false;
      this.newCustomModelDraft = '';
      const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
      this.reconcileNewEffortForModel(agent, this.newModel);
      this.reconcileNewServiceTierForModel(agent, this.newModel);
      const options = effectiveAgentModels(agent, this.newModel);
      const nextMeta = resolveModelEffortMeta(options, this.newModel, this.newEffort);
      if (this.newModel !== 'default') {
        const matched = options.find(opt => opt.value === this.newModel);
        recordRecentModel(agent?.engine ?? 'claude-code', {
          model: this.newModel,
          label: matched?.label || this.newModel,
          ...(nextMeta.supported.length > 1 ? { effort: nextMeta.active } : {}),
        });
      }
      this.modelEffortPopover = !fromSlash ? 'new' : null;
      this.syncNewModelControl(true);
      this.syncNewServiceTierControl(true);
      if (!fromSlash && !this.modelEffortPopover) this.root.querySelector<HTMLButtonElement>('[data-new-model]')?.focus();
      return Promise.resolve(true);
    }
    const item = this.current;
    if (!item || !this.canEditSessionControls(item)) return Promise.resolve(false);
    if (value === '__custom__') {
      this.modelEffortPopover = 'session';
      this.headerCustomModel = {
        workItemId: item.workItem.id,
        open: true,
        draft: item.session.model?.requested && item.session.model.requested !== 'default' ? item.session.model.requested : '',
      };
      this.render();
      this.root.querySelector<HTMLInputElement>('[data-session-model-input]')?.focus();
      return Promise.resolve(false);
    }
    this.headerCustomModel.open = false;
    this.headerCustomModel.draft = '';
    return this.commitSessionModel(item, value || 'default', opts);
  }

  private commitSessionModel(item: CockpitItem, value: string, opts?: { fromSlash?: boolean }): Promise<boolean> {
    if (!this.online) return Promise.resolve(false);
    const fromSlash = Boolean(opts?.fromSlash);
    const reqSeq = ++this.configRequestSeq;
    const stageId = item.stage.id;
    const attempt = item.stage.attempts;
    const lockKey = `${stageId}:${attempt}`;
    this.error = '';
    const agent = this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
    const engine = agent?.engine ?? 'claude-code';
    const options = sessionModelOptions(item.session.model, agent);
    const matched = options.find(opt => opt.value === value)
      ?? (value === 'default' ? options.find(opt => opt.value === 'default') : undefined);
    const prevEffort = item.session.effort;
    const nextSupported = matched?.supportedEfforts ?? [];
    const nextDefault = matched?.defaultEffort
      ?? (nextSupported.includes('high') ? 'high' : nextSupported.includes('medium') ? 'medium' : nextSupported[0]);
    const prevReq = prevEffort?.requested?.trim().toLowerCase() || 'default';
    let nextEffort = prevEffort;
    let effortPayload: string | undefined;

    if (prevEffort) {
      if (nextSupported.length) {
        const adapted = adaptEffortForModel(prevReq, nextSupported, nextDefault);
        if (adapted.adapted && adapted.from && adapted.to) {
          this.effortFallbackNotice = adapted.to === 'default'
            ? `原 ${adapted.from} 已回落至默认`
            : `原 ${adapted.from} 已就近适配至 ${adapted.to}`;
          effortPayload = adapted.requested;
        } else {
          this.effortFallbackNotice = '';
          if (engine === 'agy' && adapted.requested !== 'default') {
            effortPayload = adapted.requested;
          }
        }
        nextEffort = {
          ...prevEffort,
          supported: [...nextSupported],
          ...(nextDefault ? { defaultEffort: nextDefault } : { defaultEffort: undefined }),
          requested: adapted.requested,
          value: adapted.requested === 'default' ? nextDefault : adapted.requested,
          switchable: nextSupported.length > 1,
          ...(engine !== 'codex' ? { pending: true } : {}),
          error: undefined,
        };
      } else if (matched && engine === 'agy') {
        // agy 已知无分级模型（固定推理）：0ms 立即清空旧档位与残留强度
        this.effortFallbackNotice = prevReq !== 'default' ? `该模型为固定推理，已清除 ${prevReq}` : '';
        if (prevReq !== 'default') effortPayload = 'default';
        nextEffort = {
          ...prevEffort,
          supported: [],
          defaultEffort: undefined,
          requested: 'default',
          value: undefined,
          switchable: false,
          pending: undefined,
          error: undefined,
        };
      } else {
        this.effortFallbackNotice = '';
      }
    } else {
      this.effortFallbackNotice = '';
    }

    const prevServiceTier = item.session.serviceTier;
    const nextTierSupported = engine === 'agy' ? [] : (matched?.serviceTiers ?? []);
    const prevTierReq = prevServiceTier?.requested?.trim().toLowerCase() || 'default';
    let nextServiceTier = prevServiceTier;
    let serviceTierPayload: string | undefined;
    if (prevServiceTier && engine !== 'agy') {
      if (nextTierSupported.length) {
        const adaptedTier = adaptServiceTierForModel(prevTierReq, nextTierSupported);
        if (adaptedTier.adapted) serviceTierPayload = adaptedTier.requested;
        nextServiceTier = {
          ...prevServiceTier,
          supported: [...nextTierSupported],
          defaultServiceTier: matched?.defaultServiceTier,
          requested: adaptedTier.requested,
          switchable: true,
          ...(engine !== 'codex' && adaptedTier.adapted ? { pending: true } : {}),
          error: undefined,
        };
      } else if (matched) {
        if (prevTierReq !== 'default') serviceTierPayload = 'default';
        nextServiceTier = {
          ...prevServiceTier,
          supported: [],
          defaultServiceTier: undefined,
          requested: 'default',
          value: undefined,
          switchable: false,
          pending: undefined,
          error: undefined,
        };
      }
    }

    const nextModelState = item.session.model
      ? { ...item.session.model, requested: value, ...(engine !== 'codex' ? { pending: true } : {}), error: undefined }
      : undefined;
    if (nextModelState) {
      item.session = {
        ...item.session,
        model: nextModelState,
        ...(nextEffort ? { effort: nextEffort } : {}),
        ...(nextServiceTier ? { serviceTier: nextServiceTier } : {}),
      };
      this.pendingConfigLocks.set(lockKey, {
        seq: reqSeq,
        model: nextModelState,
        ...(nextEffort ? { effort: nextEffort } : {}),
        ...(nextServiceTier ? { serviceTier: nextServiceTier } : {}),
      });
    }
    const nextMeta = resolveModelEffortMeta(options, value, nextEffort?.requested, nextEffort, { modelPending: engine !== 'codex' });
    if (value && value !== 'default') {
      recordRecentModel(engine, {
        model: value,
        label: matched?.label || value,
        ...(nextMeta.supported.length > 1 ? { effort: nextMeta.active } : {}),
      });
    }
    this.modelEffortPopover = !fromSlash ? 'session' : null;
    this.render();
    if (!fromSlash && !this.modelEffortPopover) this.root.querySelector<HTMLButtonElement>('[data-session-model]')?.focus();
    return this.client.setSessionModel(stageId, attempt, value, effortPayload, serviceTierPayload).then(res => {
      if (this.pendingConfigLocks.get(lockKey)?.seq === reqSeq) this.pendingConfigLocks.delete(lockKey);
      if (reqSeq !== this.configRequestSeq || this.lifetime.signal.aborted) return false;
      const target = this.data?.items.find(candidate => candidate.stage.id === stageId && candidate.stage.attempts === attempt);
      if (target && res.session) {
        target.session = { ...target.session, ...res.session, rounds: target.session.rounds };
        this.render();
      } else {
        void this.refresh();
      }
      return true;
    }).catch(error => {
      if (this.pendingConfigLocks.get(lockKey)?.seq === reqSeq) this.pendingConfigLocks.delete(lockKey);
      if (reqSeq !== this.configRequestSeq || this.lifetime.signal.aborted) return false;
      this.error = (error as Error).message;
      void this.refresh();
      return false;
    });
  }

  private applyEffortVisual(track: HTMLElement, levels: readonly string[], progress: number, snapIdx: number, isDefault?: boolean): void {
    const clampedP = Math.max(0, Math.min(1, progress));
    const active = levels[snapIdx] ?? levels[0] ?? 'default';
    track.style.setProperty('--effort-p', clampedP.toFixed(4));
    track.setAttribute('aria-valuenow', String(snapIdx));
    track.setAttribute('aria-valuetext', active);
    for (const dot of track.querySelectorAll<HTMLElement>('[data-effort-dot-idx]')) {
      const i = Number(dot.dataset.effortDotIdx);
      dot.classList.toggle('is-filled', i < snapIdx);
      dot.classList.toggle('is-current', i === snapIdx);
    }
    const anchor = track.closest<HTMLElement>('.cockpit-me-anchor, [data-handoff-palette]');
    if (!anchor) return;
    const currentEl = anchor.querySelector<HTMLElement>('[data-effort-current]');
    if (currentEl) currentEl.textContent = active;
    const pillText = anchor.querySelector<HTMLElement>('[data-effort-pill-text]');
    if (pillText) pillText.textContent = active;
    const toggleBtn = anchor.querySelector<HTMLButtonElement>('[data-model-toggle]');
    if (toggleBtn) toggleBtn.dataset.effortValue = active;
    for (const bar of anchor.querySelectorAll<HTMLElement>('[data-effort-tick-idx]')) {
      bar.classList.toggle('is-on', Number(bar.dataset.effortTickIdx) <= snapIdx);
    }
    for (const btn of anchor.querySelectorAll<HTMLButtonElement>('[data-effort-label-idx]')) {
      btn.classList.toggle('is-current', Number(btn.dataset.effortLabelIdx) === snapIdx);
    }
    if (isDefault !== undefined) {
      const resetBtn = anchor.querySelector<HTMLButtonElement>('[data-effort-reset]');
      if (resetBtn) {
        resetBtn.dataset.effortIsDefault = isDefault ? 'true' : 'false';
        resetBtn.disabled = isDefault || track.dataset.effortDisabled === 'true';
      }
    }
  }

  private cancelActiveEffortDrag(): void {
    if (!this.effortDrag) return;
    const drag = this.effortDrag;
    this.effortDrag = null;
    drag.cleanup();
    if (drag.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(drag.rafId);
    drag.track.classList.remove('is-dragging');
  }

  private effortDragProgress(rect: DOMRect, clientX: number): number {
    const inset = Math.min(15, rect.width / 2);
    const usable = Math.max(1, rect.width - inset * 2);
    return Math.max(0, Math.min(1, (clientX - (rect.left + inset)) / usable));
  }

  private startEffortDrag(track: HTMLElement, event: PointerEvent): void {
    if (event.button !== 0 || track.dataset.effortDisabled === 'true') return;
    const scope = track.dataset.effortTrack as 'new' | 'session' | 'handoff';
    const levels = (track.dataset.effortLevels ?? '').split(',').filter(Boolean);
    if (levels.length <= 1) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    event.preventDefault();
    this.cancelActiveEffortDrag();
    const startIdx = Math.max(0, Math.min(levels.length - 1, Number(track.getAttribute('aria-valuenow') ?? 0)));
    const initialActive = track.getAttribute('aria-valuetext') ?? levels[startIdx];
    const p = this.effortDragProgress(rect, event.clientX);
    const snapIdx = Math.round(p * (levels.length - 1));
    track.classList.add('is-dragging');
    try { track.setPointerCapture?.(event.pointerId); } catch {}
    const onMove = (ev: PointerEvent) => { this.moveEffortDrag(ev); };
    const onUp = (ev: PointerEvent) => { this.endEffortDrag(ev, false); };
    const onCancel = (ev: PointerEvent) => { this.endEffortDrag(ev, true); };
    const cleanup = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
    this.effortDrag = {
      scope, track, levels, pointerId: event.pointerId, rect,
      startIdx, activeIdx: snapIdx, initialActive, rafId: 0, pendingClientX: event.clientX,
      cleanup,
    };
    this.applyEffortVisual(track, levels, p, snapIdx);
  }

  private moveEffortDrag(event: PointerEvent): void {
    const drag = this.effortDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.pendingClientX = event.clientX;
    const flush = () => {
      const activeDrag = this.effortDrag;
      if (!activeDrag) return;
      activeDrag.rafId = 0;
      const p = this.effortDragProgress(activeDrag.rect, activeDrag.pendingClientX);
      const snapIdx = Math.round(p * (activeDrag.levels.length - 1));
      activeDrag.activeIdx = snapIdx;
      this.applyEffortVisual(activeDrag.track, activeDrag.levels, p, snapIdx);
    };
    if (typeof requestAnimationFrame === 'function') {
      if (!drag.rafId) drag.rafId = requestAnimationFrame(flush);
    } else {
      flush();
    }
  }

  private endEffortDrag(event: PointerEvent, cancelled: boolean): void {
    const drag = this.effortDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    this.effortDrag = null;
    drag.cleanup();
    if (drag.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(drag.rafId);
    const { scope, track, levels, rect, startIdx, initialActive } = drag;
    try { track.releasePointerCapture?.(event.pointerId); } catch {}
    track.classList.remove('is-dragging');
    const finalIdx = cancelled
      ? startIdx
      : Math.round(this.effortDragProgress(rect, event.clientX) * (levels.length - 1));
    const snapP = levels.length > 1 ? finalIdx / (levels.length - 1) : 1;
    this.suppressNextClick = true;
    setTimeout(() => { this.suppressNextClick = false; }, 0);
    this.applyEffortVisual(track, levels, snapP, finalIdx);
    if (!cancelled) {
      const finalLevel = levels[finalIdx];
      if (finalLevel && (finalLevel !== initialActive || finalIdx !== startIdx)) {
        this.selectEffort(scope, finalLevel);
      }
    }
  }

  private selectEffort(scope: 'new' | 'session' | 'handoff', level: string): void {
    if (scope === 'handoff') {
      this.setHandoffPaletteEffort(level);
      return;
    }
    const hadNotice = Boolean(this.effortFallbackNotice);
    this.effortFallbackNotice = '';
    if (scope === 'new') {
      this.newEffort = level;
      const track = this.root.querySelector<HTMLElement>('[data-effort-track="new"]');
      const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
      const options = effectiveAgentModels(agent, this.newModel);
      const meta = resolveModelEffortMeta(options, this.newModel, this.newEffort);
      if (this.newModel !== 'default') {
        const matched = options.find(opt => opt.value === this.newModel);
        recordRecentModel(agent?.engine ?? 'claude-code', {
          model: this.newModel,
          label: matched?.label || this.newModel,
          effort: meta.active,
        });
      }
      if (track && meta.supported.length > 1 && !hadNotice) {
        const idx = Math.max(0, meta.supported.indexOf(meta.active));
        this.applyEffortVisual(track, meta.supported, idx / (meta.supported.length - 1), idx, meta.isDefault);
        const wrap = this.root.querySelector<HTMLElement>('[data-new-model-wrap]');
        const disabled = !this.online || this.busy || !this.data?.available || !this.data.agents.length;
        if (wrap) wrap.dataset.modelKey = this.newModelControlKey(agent, disabled);
        return;
      }
      this.syncNewModelControl(true);
      return;
    }
    const item = this.current;
    if (!item || !this.canEditSessionControls(item)) return;
    const reqSeq = ++this.configRequestSeq;
    const stageId = item.stage.id;
    const attempt = item.stage.attempts;
    const lockKey = `${stageId}:${attempt}`;
    this.error = '';
    const agent = this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
    const engine = agent?.engine ?? 'claude-code';
    const options = sessionModelOptions(item.session.model, agent);
    const selectedModel = item.session.model?.requested?.trim() || 'default';
    const nextEffortState: SessionEffortState = {
      ...(item.session.effort ?? { requested: level, switchable: true }),
      requested: level,
      value: level === 'default' ? (item.session.effort?.defaultEffort ?? item.session.effort?.value) : level,
      ...(engine !== 'codex' ? { pending: true } : {}),
      error: undefined,
    };
    item.session = { ...item.session, effort: nextEffortState };
    this.pendingConfigLocks.set(lockKey, {
      seq: reqSeq,
      ...(item.session.model ? { model: item.session.model } : {}),
      effort: nextEffortState,
      ...(item.session.serviceTier ? { serviceTier: item.session.serviceTier } : {}),
    });
    const meta = resolveModelEffortMeta(options, selectedModel, level, nextEffortState, { modelPending: Boolean(item.session.model?.pending) });
    if (selectedModel !== 'default') {
      const matched = options.find(opt => opt.value === selectedModel);
      recordRecentModel(engine, {
        model: selectedModel,
        label: matched?.label || selectedModel,
        effort: meta.active,
      });
    }
    const track = this.root.querySelector<HTMLElement>('[data-effort-track="session"]');
    if (track && meta.supported.length > 1 && !hadNotice) {
      const idx = Math.max(0, meta.supported.indexOf(meta.active));
      this.applyEffortVisual(track, meta.supported, idx / (meta.supported.length - 1), idx, meta.isDefault);
      const controlsEl = this.root.querySelector<HTMLElement>('[data-session-compose-controls]');
      if (controlsEl) controlsEl.dataset.controlsKey = this.sessionComposeControlsKey(item, agent, engine);
    } else {
      this.render();
    }
    void this.client.setSessionEffort(stageId, attempt, level).then(res => {
      if (this.pendingConfigLocks.get(lockKey)?.seq === reqSeq) this.pendingConfigLocks.delete(lockKey);
      if (reqSeq !== this.configRequestSeq || this.lifetime.signal.aborted) return;
      const target = this.data?.items.find(candidate => candidate.stage.id === stageId && candidate.stage.attempts === attempt);
      if (target && res.session) {
        target.session = { ...target.session, ...res.session, rounds: target.session.rounds };
        const liveTrack = this.root.querySelector<HTMLElement>('[data-effort-track="session"]');
        if (liveTrack && this.modelEffortPopover === 'session' && !this.effortDrag && !target.session.effort?.error) {
          const updatedMeta = resolveModelEffortMeta(options, target.session.model?.requested?.trim() || 'default', target.session.effort?.requested, target.session.effort, {
            modelPending: Boolean(target.session.model?.pending),
          });
          if (updatedMeta.supported.join(',') === liveTrack.dataset.effortLevels) {
            const idx = Math.max(0, updatedMeta.supported.indexOf(updatedMeta.active));
            this.applyEffortVisual(liveTrack, updatedMeta.supported, updatedMeta.supported.length > 1 ? idx / (updatedMeta.supported.length - 1) : 1, idx, updatedMeta.isDefault);
            const controlsEl = this.root.querySelector<HTMLElement>('[data-session-compose-controls]');
            if (controlsEl) controlsEl.dataset.controlsKey = this.sessionComposeControlsKey(target, agent, engine);
            return;
          }
        }
        this.render();
      } else {
        void this.refresh();
      }
    }).catch(error => {
      if (this.pendingConfigLocks.get(lockKey)?.seq === reqSeq) this.pendingConfigLocks.delete(lockKey);
      if (reqSeq !== this.configRequestSeq || this.lifetime.signal.aborted) return;
      this.error = (error as Error).message;
      void this.refresh();
    });
  }

  private reconcileNewEffortForModel(agent: CockpitAgent | undefined, modelValue: string): void {
    if (this.newEffort === 'default') { this.effortFallbackNotice = ''; return; }
    const options = effectiveAgentModels(agent, modelValue);
    const meta = resolveModelEffortMeta(options, modelValue, this.newEffort);
    const adapted = adaptEffortForModel(this.newEffort, meta.supported, meta.defaultEffort);
    if (adapted.adapted && adapted.from && adapted.to) {
      this.newEffort = adapted.requested;
      this.effortFallbackNotice = adapted.to === 'default'
        ? `原 ${adapted.from} 已回落至默认`
        : `原 ${adapted.from} 已就近适配至 ${adapted.to}`;
    } else {
      this.effortFallbackNotice = '';
    }
  }

  private reconcileNewServiceTierForModel(agent: CockpitAgent | undefined, modelValue: string): void {
    const options = effectiveAgentModels(agent, modelValue);
    const meta = resolveModelServiceTierMeta(options, modelValue, this.newServiceTier, undefined, { engine: agent?.engine });
    if (this.newServiceTier !== 'default') {
      const adapted = adaptServiceTierForModel(this.newServiceTier, meta.supported);
      this.newServiceTier = adapted.requested;
    }
    if (meta.supported.length < 2 && this.serviceTierPopover === 'new') {
      this.serviceTierPopover = null;
    }
  }

  private selectServiceTier(scope: 'new' | 'session', tierId: string): void {
    const targetTier = tierId.trim().toLowerCase() || 'default';
    if (scope === 'new') {
      if (!this.online || this.busy) return;
      this.newServiceTier = targetTier;
      this.serviceTierPopover = null;
      this.syncNewServiceTierControl(true);
      this.root.querySelector<HTMLButtonElement>('[data-service-tier-toggle="new"]')?.focus();
      return;
    }
    const item = this.current;
    if (!item || !this.canEditSessionControls(item)) return;
    this.serviceTierPopover = null;
    const reqSeq = ++this.configRequestSeq;
    const stageId = item.stage.id;
    const attempt = item.stage.attempts;
    const lockKey = `${stageId}:${attempt}`;
    this.error = '';
    const agent = this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop));
    const engine = agent?.engine ?? 'claude-code';
    const nextTierState: SessionServiceTierState = {
      ...(item.session.serviceTier ?? { requested: targetTier, switchable: true }),
      requested: targetTier,
      ...(targetTier === 'default' ? { state: undefined, disabledReason: undefined } : {}),
      ...(engine !== 'codex' ? { pending: true } : {}),
      error: undefined,
    };
    item.session = { ...item.session, serviceTier: nextTierState };
    this.pendingConfigLocks.set(lockKey, {
      seq: reqSeq,
      ...(item.session.model ? { model: item.session.model } : {}),
      ...(item.session.effort ? { effort: item.session.effort } : {}),
      serviceTier: nextTierState,
    });
    this.render();
    this.root.querySelector<HTMLButtonElement>('[data-service-tier-toggle="session"]')?.focus();
    void this.client.setSessionServiceTier(stageId, attempt, targetTier).then(res => {
      if (this.pendingConfigLocks.get(lockKey)?.seq === reqSeq) this.pendingConfigLocks.delete(lockKey);
      if (reqSeq !== this.configRequestSeq || this.lifetime.signal.aborted) return;
      const target = this.data?.items.find(candidate => candidate.stage.id === stageId && candidate.stage.attempts === attempt);
      if (target && res.session) {
        target.session = { ...target.session, ...res.session, rounds: target.session.rounds };
        this.render();
      } else {
        void this.refresh();
      }
    }).catch(error => {
      if (this.pendingConfigLocks.get(lockKey)?.seq === reqSeq) this.pendingConfigLocks.delete(lockKey);
      if (reqSeq !== this.configRequestSeq || this.lifetime.signal.aborted) return;
      this.error = (error as Error).message;
      void this.refresh();
    });
  }

  private bind(): void {
    const signal = this.lifetime.signal;
    // 侧栏项目拖拽排序（HTML5 拖放；窗口关掉了原生拖放，WebView 里照常可用）
    this.root.addEventListener('dragstart', event => {
      const row = (event.target as Element).closest?.<HTMLElement>('[data-project-drag]');
      if (!row || !this.online || this.busy) return;
      const id = row.dataset.projectDrag!;
      this.closeProjectMenu();
      this.projectDrag = { id };
      const dragEvent = event as DragEvent;
      if (dragEvent.dataTransfer) {
        dragEvent.dataTransfer.effectAllowed = 'move';
        dragEvent.dataTransfer.setData('text/plain', id);
      }
      row.closest('[data-project-group]')?.classList.add('is-dragging');
    }, { signal });
    this.root.addEventListener('dragover', event => {
      if (!this.projectDrag) return;
      const group = (event.target as Element).closest?.<HTMLElement>('[data-cockpit-nav] [data-project-group]') ?? null;
      if (!group) return;
      event.preventDefault();
      const dragEvent = event as DragEvent;
      if (dragEvent.dataTransfer) dragEvent.dataTransfer.dropEffect = 'move';
      this.updateProjectDropTarget(group, (event as MouseEvent).clientY ?? 0);
    }, { signal });
    this.root.addEventListener('drop', event => {
      if (!this.projectDrag) return;
      event.preventDefault();
      event.stopPropagation();
      const { id, overId, placement } = this.projectDrag;
      this.endProjectDrag();
      if (overId && placement) void this.moveProject(id, overId, placement);
      else this.render();
    }, { signal, capture: true });
    this.root.addEventListener('dragend', () => {
      if (!this.projectDrag) return;
      this.endProjectDrag();
      this.render();
    }, { signal });
    this.root.addEventListener('toggle', event => {
      const details = event.target as HTMLDetailsElement;
      if (details.matches?.('[data-ended-drawer]')) { this.endedOpen = details.open; return; }
      if (details.matches?.('details[data-dlg-conclusion]')) {
        const dlgId = details.dataset.dlgConclusion!;
        if (details.open) this.expandedDelegationConclusions.add(dlgId);
        else this.expandedDelegationConclusions.delete(dlgId);
        return;
      }
      if (details.matches?.('[data-project-group]')) {
        const projectId = details.dataset.projectGroup!;
        const wasCollapsed = this.collapsedProjects.has(projectId);
        if (details.open) this.collapsedProjects.delete(projectId);
        else this.collapsedProjects.add(projectId);
        if (wasCollapsed === details.open) this.saveCollapsedProjects();
        return;
      }
      const inDelegationWb = Boolean(details.closest('[data-session-delegation]'));
      if (!inDelegationWb && details.matches?.('details.session-process[data-turn]') && this.current) {
        const wasOpen = details.dataset.renderedOpen === 'true';
        if (details.open === wasOpen) return;
        details.dataset.renderedOpen = details.open ? 'true' : 'false';
        const turnKey = `${this.current.workItem.id}:${details.dataset.turn!}`;
        if (details.open) {
          this.manualOpenTurns.add(turnKey);
          this.manualClosedTurns.delete(turnKey);
        } else {
          this.manualOpenTurns.delete(turnKey);
          this.manualClosedTurns.add(turnKey);
        }
        return;
      }
      if (inDelegationWb) {
        if (details.dataset.activityGroup) {
          if (details.open) this.childOpenGroups.add(details.dataset.activityGroup);
          else this.childOpenGroups.delete(details.dataset.activityGroup);
        } else if (details.dataset.reasoningStep) {
          if (details.open) this.childOpenGroups.add(details.dataset.reasoningStep);
          else this.childOpenGroups.delete(details.dataset.reasoningStep);
        }
      } else if (this.current && details.matches?.('details[data-activity-group], details[data-step], details[data-image-group]')) {
        const wasOpen = details.dataset.renderedOpen === 'true';
        if (details.open !== wasOpen) {
          details.dataset.renderedOpen = details.open ? 'true' : 'false';
          if (details.open) {
            const parentTurn = details.closest<HTMLDetailsElement>('details.session-process[data-turn]');
            if (parentTurn?.dataset.turn) {
              const turnKey = `${this.current.workItem.id}:${parentTurn.dataset.turn}`;
              this.manualOpenTurns.add(turnKey);
              this.manualClosedTurns.delete(turnKey);
            }
          }
        }
      }
      if (!details.matches?.('details.session-tool[data-step]')) return;
      if (inDelegationWb && details.dataset.step) {
        if (details.open) this.childOpenSteps.add(details.dataset.step);
        else this.childOpenSteps.delete(details.dataset.step);
      }
      if (!details.open) return;
      const content = details.querySelector<HTMLElement>('[data-session-tool-content]');
      const activeWb = activeWorkbenchTab(this.workbench);
      const item = inDelegationWb
        ? (activeWb?.kind === 'delegation' ? activeWb.item : undefined)
        : this.current;
      const step = item?.session.rounds.flatMap(round => round.steps).find(candidate => candidate.id === details.dataset.step);
      if (!content || !step || content.dataset.loaded === 'true') return;
      const worktree = item?.session.worktree ?? this.current?.session.worktree;
      content.innerHTML = sessionToolContentHtml(step, this.expandedOutputs, worktree);
      content.dataset.loaded = 'true';
      content.dataset.contentKey = stepContentKey(step, this.expandedOutputs, worktree);
    }, { signal, capture: true });
    const confirmDialogEl = this.root.querySelector<HTMLDialogElement>('[data-session-confirm]');
    confirmDialogEl?.addEventListener('cancel', event => {
      event.preventDefault();
      this.cancelConfirmDialog();
    }, { signal });
    const trackConfirmBackdrop = (event: Event) => {
      this.confirmBackdropDown = event.target === confirmDialogEl;
    };
    confirmDialogEl?.addEventListener('pointerdown', trackConfirmBackdrop, { signal });
    confirmDialogEl?.addEventListener('mousedown', trackConfirmBackdrop, { signal });
    this.root.addEventListener('contextmenu', event => {
      if (this.projectMenu) this.closeProjectMenu();
      const button = (event.target as Element).closest?.<HTMLElement>('[data-cockpit-nav] [data-session]');
      if (!button) {
        if (this.contextMenu) this.closeContextMenu();
        return;
      }
      event.preventDefault();
      if (this.railPopover) { this.railPopover = null; this.renderRailState(); }
      if (this.modelEffortPopover) {
        this.modelEffortPopover = null;
        this.newCustomModelOpen = false;
        this.headerCustomModel.open = false;
      }
      this.closePermissionPopover();
      this.closeServiceTierPopover();
      this.closeAgentPopover();
      this.closeComposerAddPopover();
      const workItemId = button.dataset.session!;
      this.contextMenu = { workItemId, x: event.clientX, y: event.clientY };
      this.syncContextTargetHighlight();
      this.renderContextMenu();
      this.root.querySelector<HTMLButtonElement>('[data-session-context-menu] [role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    }, { signal });
    this.root.addEventListener('click', event => {
      const suppressOutsideEffortClose = this.suppressNextClick;
      this.suppressNextClick = false;
      // 关闭其他浮层会重画控件（包括 SVG）；先保留本次真正点击的入口。
      const target = (event.target as Element).closest<HTMLElement>('button');
      const anchor = (event.target as Element).closest?.<HTMLAnchorElement>('a[href], a[data-link-kind]');
      const dialog = event.target as HTMLElement;
      if (dialog.matches?.('dialog[data-attachment-viewer]')) { this.imageViewerSeq++; (dialog as HTMLDialogElement).close(); return; }
      if (dialog.matches?.('dialog[data-session-confirm]')) {
        const fromBackdrop = this.confirmBackdropDown;
        this.confirmBackdropDown = false;
        if (fromBackdrop) this.cancelConfirmDialog();
        return;
      }
      this.confirmBackdropDown = false;
      if (this.contextMenu && !(event.target as Element).closest?.('[data-session-context-menu]')) {
        this.closeContextMenu();
      }
      if (this.projectMenu && !(event.target as Element).closest?.('[data-project-menu]') && !(event.target as Element).closest?.('[data-project-menu-toggle]')) {
        this.closeProjectMenu();
      }
      if (this.railPopover && !(event.target as Element).closest?.('.cockpit-rail-item')) {
        this.railPopover = null;
        this.renderRailState();
      }
      if (!suppressOutsideEffortClose && this.modelEffortPopover && !(event.target as Element).closest?.('.cockpit-me-anchor')) {
        this.modelEffortPopover = null;
        this.newCustomModelOpen = false;
        this.headerCustomModel.open = false;
        this.render();
      }
      if (this.permissionPopover && !(event.target as Element).closest?.('.cockpit-permission-anchor')) this.closePermissionPopover();
      if (this.serviceTierPopover && !(event.target as Element).closest?.('.cockpit-speed-anchor')) this.closeServiceTierPopover();
      if (this.agentPopoverOpen && !(event.target as Element).closest?.('.cockpit-agent-anchor')) this.closeAgentPopover();
      if (this.projectPopoverOpen && !(event.target as Element).closest?.('.cockpit-project-anchor')) this.closeProjectPopover();
      if (this.contextPopoverOpen && !(event.target as Element).closest?.('.cockpit-context-anchor')) {
        this.contextPopoverOpen = false;
        this.render();
      }
      if (this.sessionMoreMenuOpen && !(event.target as Element).closest?.('.session-more-anchor')) {
        this.sessionMoreMenuOpen = false;
        this.escapeOptions = false;
        this.render();
      }
      if (this.sessionOverviewOpen && !(event.target as Element).closest?.('.session-overview-anchor')) {
        this.sessionOverviewOpen = false;
        this.render();
      }
      if (this.wbOpenMenuOpen && !(event.target as Element).closest?.('.wb-open-anchor')) {
        this.wbOpenMenuOpen = false;
        this.renderFile();
      }
      if (this.collabPopoverScope && !(event.target as Element).closest?.('[data-collab-control]')) {
        const prev = this.collabPopoverScope;
        this.collabPopoverScope = null;
        this.collabFocusedReviewerSlot = null;
        if (prev === 'new') this.syncNewCollabControl();
        else if (this.current) this.renderSession(this.current);
        else this.render();
      }
      if (this.composerAddPopover && !(event.target as Element).closest?.('.composer-add-anchor')) {
        this.closeComposerAddPopover();
      }
      if (
        !suppressOutsideEffortClose
        && this.handoffPalette
        && !(event.target as Element).closest?.('[data-handoff-palette-host]')
        && !(event.target as Element).closest?.('[data-session-switch-toggle]')
      ) {
        this.closeHandoffPalette(false);
        this.render();
      }
      const clickedEditor = (event.target as Element).closest?.<HTMLElement>('[data-composer-editor]');
      if (this.slashCtrl.isOpen && !(event.target as Element).closest?.('[data-slash-popover]') && !clickedEditor && !(event.target as Element).matches?.('textarea[name="goal"], textarea[name="input"]')) {
        this.slashCtrl.close();
      }
      if (clickedEditor) {
        handleComposerTokenClick(clickedEditor, event);
        this.slashCtrl.updateFromEditor(clickedEditor, clickedEditor.dataset.composerEditor === 'new' ? 'new' : 'session');
      } else if ((event.target as Element).matches?.('textarea[name="goal"], textarea[name="input"]')) {
        const textarea = event.target as HTMLTextAreaElement;
        this.slashCtrl.syncFromMirrorTextarea(textarea, textarea.name === 'goal' ? 'new' : 'session');
      }
      if (anchor && !anchor.hasAttribute('download')) { event.preventDefault(); this.openLink(anchor); return; }
      if (!target || target.hasAttribute('disabled')) return;
      if (target.hasAttribute('data-code-copy')) { void this.copyCodeBlock(target as HTMLButtonElement); return; }
      if (target.dataset.slashIdx !== undefined) {
        this.slashCtrl.executeRow(Number(target.dataset.slashIdx), 'enter');
        return;
      }
      if (target.hasAttribute('data-slash-back')) {
        this.slashCtrl.backSubmenu();
        return;
      }
      if (target.dataset.openSkillName) {
        const item = this.current;
        const agent = item ? this.data?.agents.find(candidate => candidate.id === (item.stage.agentId ?? item.workItem.requestedAgents?.develop)) : undefined;
        const tab = (agent?.engine === 'codex' || agent?.engine === 'agy' || agent?.engine === 'claude-code') ? agent.engine : 'all';
        this.openSkillsView(tab, target.dataset.openSkillName);
        return;
      }
      if (target.hasAttribute('data-rail-engines')) {
        if (this.activeView === 'engines') {
          this.activeView = 'sessions';
          this.render();
        } else {
          this.openEnginesView();
        }
        return;
      }
      if (target.hasAttribute('data-rail-skills')) {
        this.openSkillsView();
        return;
      }
      if (target.dataset.openSkillsEngine) {
        this.railPopover = null;
        this.openSkillsView(target.dataset.openSkillsEngine as SkillsViewTab);
        return;
      }
      if (this.handleCollabNavigation(target as HTMLButtonElement)) return;
      if (target.hasAttribute('data-open-engines-view')) {
        const eng = target.dataset.openEnginesView?.trim();
        const engineId = eng && eng !== 'all' ? eng : undefined;
        this.railPopover = null;
        this.agentPopoverOpen = false;
        this.openEnginesView(engineId);
        return;
      }
      if (target.dataset.sessionRotationConfirm) {
        const stageId = target.dataset.sessionRotationConfirm;
        void this.action(async () => { await this.client.confirmAccountRotation(stageId, Number(target.dataset.attempt)); });
        return;
      }
      if (target.dataset.skillsTab) {
        this.skillsCtrl?.setTab(target.dataset.skillsTab as SkillsViewTab);
        return;
      }
      if (target.hasAttribute('data-skills-refresh')) {
        void this.skillsCtrl?.loadSnapshot(true);
        return;
      }
      if (target.dataset.skillSelect) {
        void this.skillsCtrl?.selectSkill(target.dataset.skillSelect);
        return;
      }
      if (target.dataset.skillFile !== undefined) {
        void this.skillsCtrl?.selectFile(target.dataset.skillFile);
        return;
      }
      if (target.dataset.skillToggle && target.dataset.skillToggleEngine) {
        void this.skillsCtrl?.toggle(
          target.dataset.skillToggle,
          target.dataset.skillToggleEngine as SkillEngine,
          target.dataset.skillToggleNext === 'true',
        );
        return;
      }
      if (target.dataset.skillReveal) {
        void this.skillsCtrl?.reveal(target.dataset.skillReveal);
        return;
      }
      if (target.dataset.skillCopyPath) {
        void this.skillsCtrl?.copyPath(target.dataset.skillCopyPath);
        return;
      }
      if (target.dataset.composerAddToggle) {
        const scope = target.dataset.composerAddToggle === 'new' ? 'new' : 'session';
        const opening = this.composerAddPopover !== scope;
        if (opening) {
          this.closeCompetingPopovers();
          this.slashCtrl.close();
          this.contextPopoverOpen = false;
          this.sessionMoreMenuOpen = false;
          this.sessionOverviewOpen = false;
          this.composerAddPopover = scope;
        } else {
          this.composerAddPopover = null;
        }
        if (scope === 'new') this.syncNewGoalControl();
        else if (this.current) this.syncSessionComposerAddAndGoal(this.current);
        else this.render();
        if (opening) {
          this.positionComposerAddPopover(scope);
          this.root.querySelector<HTMLButtonElement>(`[data-composer-add-popover="${scope}"] [role^="menuitem"]:not(:disabled)`)?.focus({ preventScroll: true });
        } else {
          this.root.querySelector<HTMLButtonElement>(`[data-composer-add-toggle="${scope}"]`)?.focus();
        }
        return;
      }
      if (target.dataset.composerAddGoal) {
        const scope = target.dataset.composerAddGoal === 'new' ? 'new' : 'session';
        this.toggleComposerGoal(scope);
        return;
      }
      if (target.dataset.composerGoalClear) {
        const scope = target.dataset.composerGoalClear === 'new' ? 'new' : 'session';
        this.clearComposerGoal(scope);
        return;
      }
      if (target.hasAttribute('data-session-more-toggle')) {
        this.sessionMoreMenuOpen = !this.sessionMoreMenuOpen;
        if (!this.sessionMoreMenuOpen) this.escapeOptions = false;
        this.sessionOverviewOpen = false;
        this.contextPopoverOpen = false;
        this.permissionPopover = null;
        this.serviceTierPopover = null;
        this.agentPopoverOpen = false;
        this.modelEffortPopover = null;
        this.composerAddPopover = null;
        this.railPopover = null;
        this.render();
        return;
      }
      if (target.hasAttribute('data-session-overview-toggle')) {
        this.sessionOverviewOpen = !this.sessionOverviewOpen;
        this.sessionMoreMenuOpen = false;
        this.escapeOptions = false;
        this.contextPopoverOpen = false;
        this.permissionPopover = null;
        this.serviceTierPopover = null;
        this.agentPopoverOpen = false;
        this.modelEffortPopover = null;
        this.composerAddPopover = null;
        this.railPopover = null;
        this.render();
        return;
      }
      if (target.hasAttribute('data-context-toggle')) {
        this.contextPopoverOpen = !this.contextPopoverOpen;
        this.permissionPopover = null;
        this.serviceTierPopover = null;
        this.agentPopoverOpen = false;
        this.modelEffortPopover = null;
        this.composerAddPopover = null;
        this.railPopover = null;
        this.render();
        return;
      }
      if (target.hasAttribute('data-project-pick-toggle')) {
        const opening = !this.projectPopoverOpen;
        this.projectPopoverOpen = opening;
        this.agentPopoverOpen = false;
        this.permissionPopover = null;
        this.serviceTierPopover = null;
        this.modelEffortPopover = null;
        this.composerAddPopover = null;
        this.railPopover = null;
        this.render();
        if (opening) this.root.querySelector<HTMLButtonElement>('[data-project-popover] [aria-selected="true"]')?.focus({ preventScroll: true });
        else this.root.querySelector<HTMLButtonElement>('[data-project-pick-toggle]')?.focus();
        return;
      }
      if (target.dataset.projectPick) {
        if (!this.online || this.busy) return;
        this.selectNewProject(target.dataset.projectPick);
        this.root.querySelector<HTMLButtonElement>('[data-project-pick-toggle]')?.focus();
        return;
      }
      if (target.hasAttribute('data-agent-toggle')) {
        const opening = !this.agentPopoverOpen;
        this.agentPopoverOpen = opening;
        this.projectPopoverOpen = false;
        this.permissionPopover = null;
        this.serviceTierPopover = null;
        this.modelEffortPopover = null;
        this.composerAddPopover = null;
        this.newCustomModelOpen = false;
        this.headerCustomModel.open = false;
        this.railPopover = null;
        this.render();
        if (opening) {
          this.positionAgentPopover();
          this.root.querySelector<HTMLButtonElement>('[data-agent-popover] [aria-selected="true"]')?.focus({ preventScroll: true });
        } else this.root.querySelector<HTMLButtonElement>('[data-agent-toggle]')?.focus();
        return;
      }
      if (target.dataset.newWorkspaceMode) {
        const mode = target.dataset.newWorkspaceMode;
        if (mode === 'local' || mode === 'worktree') this.selectNewWorkspaceMode(mode);
        return;
      }
      if (target.hasAttribute('data-switch-new-worktree')) {
        this.selectNewWorkspaceMode('worktree');
        return;
      }
      if (target.dataset.agentPick) {
        const agentId = target.dataset.agentPick;
        if (!this.online || this.busy || !this.newAgents().some(candidate => candidate.id === agentId)) return;
        this.agentPopoverOpen = false;
        if (agentId !== this.newAgent) this.selectNewAgent(agentId);
        else this.syncNewAgentControl();
        this.root.querySelector<HTMLButtonElement>('[data-agent-toggle]')?.focus();
        return;
      }
      if (target.dataset.permissionToggle) {
        const scope = target.dataset.permissionToggle as 'new' | 'session';
        const opening = this.permissionPopover !== scope;
        this.permissionPopover = opening ? scope : null;
        this.serviceTierPopover = null;
        this.agentPopoverOpen = false;
        this.modelEffortPopover = null;
        this.composerAddPopover = null;
        this.closeHandoffPalette(false);
        this.newCustomModelOpen = false;
        this.headerCustomModel.open = false;
        this.railPopover = null;
        this.render();
        if (opening) {
          this.positionPermissionPopover(scope);
          this.root.querySelector<HTMLButtonElement>(`[data-permission-popover="${scope}"] [aria-selected="true"]`)?.focus({ preventScroll: true });
        } else this.root.querySelector<HTMLButtonElement>(`[data-permission-toggle="${scope}"]`)?.focus();
        return;
      }
      if (target.dataset.serviceTierToggle) {
        const scope = target.dataset.serviceTierToggle as 'new' | 'session';
        const mode = target.dataset.serviceTierMode;
        if (mode === 'toggle') {
          const nextTier = target.dataset.serviceTierTarget || 'default';
          this.selectServiceTier(scope, nextTier);
          return;
        }
        const opening = this.serviceTierPopover !== scope;
        this.serviceTierPopover = opening ? scope : null;
        this.permissionPopover = null;
        this.agentPopoverOpen = false;
        this.modelEffortPopover = null;
        this.composerAddPopover = null;
        this.newCustomModelOpen = false;
        this.headerCustomModel.open = false;
        this.railPopover = null;
        this.render();
        if (opening) {
          this.positionServiceTierPopover(scope);
          this.root.querySelector<HTMLButtonElement>(`[data-service-tier-popover="${scope}"] [aria-selected="true"]`)?.focus({ preventScroll: true });
        } else this.root.querySelector<HTMLButtonElement>(`[data-service-tier-toggle="${scope}"]`)?.focus();
        return;
      }
      if (target.dataset.serviceTierPick && target.dataset.serviceTierScope) {
        const scope = target.dataset.serviceTierScope as 'new' | 'session';
        this.selectServiceTier(scope, target.dataset.serviceTierPick);
        return;
      }
      if (target.dataset.permissionPick && target.dataset.permissionScope) {
        const scope = target.dataset.permissionScope as 'new' | 'session';
        const mode = permissionModes.find(value => value === target.dataset.permissionPick);
        if (!mode || !this.online || this.busy) return;
        this.permissionPopover = null;
        if (scope === 'new') {
          this.newPermissionMode = mode;
          this.syncNewPermissionControl();
          this.root.querySelector<HTMLButtonElement>('[data-permission-toggle="new"]')?.focus();
        } else if (this.current && this.canEditSessionControls(this.current)) {
          const item = this.current;
          const restoreFocus = () => {
            if (this.selected === item.workItem.id) this.root.querySelector<HTMLButtonElement>('[data-permission-toggle="session"]')?.focus();
          };
          if (mode === coercePermissionMode(item.session.permissionMode)) { this.render(); restoreFocus(); }
          else void this.action(async () => { await this.client.setSessionPermissionMode(item.stage.id, item.stage.attempts, mode); }).then(restoreFocus);
        }
        return;
      }
      if (target.dataset.modelToggle) {
        const next = target.dataset.modelToggle as 'new' | 'session';
        const opening = this.modelEffortPopover !== next;
        if (!opening) {
          this.modelEffortPopover = null;
          this.newCustomModelOpen = false;
          this.headerCustomModel.open = false;
        } else {
          this.modelEffortPopover = next;
          this.serviceTierPopover = null;
          this.agentPopoverOpen = false;
          this.composerAddPopover = null;
          this.closeHandoffPalette(false);
          if (this.railPopover) { this.railPopover = null; this.renderRailState(); }
        }
        this.render();
        if (opening) this.positionModelEffortPopover(next);
        return;
      }
      if (target.dataset.modelPick && target.dataset.modelScope) {
        this.selectModel(target.dataset.modelScope as 'new' | 'session', target.dataset.modelPick);
        return;
      }
      if (target.dataset.effortPick && target.dataset.effortScope) {
        this.selectEffort(target.dataset.effortScope as 'new' | 'session' | 'handoff', target.dataset.effortPick);
        return;
      }
      if (target.dataset.effortReset) {
        this.selectEffort(target.dataset.effortReset as 'new' | 'session' | 'handoff', 'default');
        return;
      }
      if (target.hasAttribute('data-rail-toggle-nav')) {
        if (this.activeView === 'skills' || this.activeView === 'engines') {
          this.activeView = 'sessions';
          this.render();
        } else {
          this.navAutoCollapsedByWorkbench = false;
          this.navCollapsed = !this.navCollapsed;
          this.renderRailState();
        }
        return;
      }
      if (target.dataset.railPopoverToggle) {
        const next = target.dataset.railPopoverToggle as 'theme' | 'core';
        this.railPopover = this.railPopover === next ? null : next;
        this.renderRailState();
        return;
      }
      if (target.dataset.themeChoice) {
        this.applyTheme(target.dataset.themeChoice as 'system' | 'light' | 'dark');
        this.railPopover = null;
        this.renderRailState();
        return;
      }
      if (target.hasAttribute('data-cockpit-engines-refresh')) { void this.refreshEngines(); return; }
      if (target.hasAttribute('data-open-mobile-pairing')) { this.railPopover = null; this.renderRailState(); this.confirmDialog = { kind: 'mobile-pairing' }; this.renderConfirmDialog(); return; }
    if (target.hasAttribute('data-open-process-governance')) { this.railPopover = null; this.renderRailState(); this.openProcessGovernanceDialog(); return; }
      if (target.hasAttribute('data-proc-refresh') && this.confirmDialog?.kind === 'process-governance') { this.openProcessGovernanceDialog(this.confirmDialog.notice); return; }
      if (target.hasAttribute('data-proc-park-idle') && this.confirmDialog?.kind === 'process-governance') { void this.runParkAllIdleFromDialog(); return; }
      if (target.dataset.procPark && this.confirmDialog?.kind === 'process-governance') { void this.runParkOneFromDialog(target.dataset.procPark); return; }
      if (target.dataset.procOpenSession && this.confirmDialog?.kind === 'process-governance') {
        const id = target.dataset.procOpenSession;
        this.closeConfirmDialog();
        this.requestSelect(id);
        return;
      }
      if (target.hasAttribute('data-restart-core')) {
        void this.requestCoreRestart(false);
        return;
      }
      if (target.hasAttribute('data-core-restart-confirm-force')) {
        void this.requestCoreRestart(true);
        return;
      }
      if (target.hasAttribute('data-core-restart-cancel')) {
        this.coreRestartInlineConfirm = undefined;
        this.renderCoreSyncBanner();
        return;
      }
      if (target.hasAttribute('data-core-sync-dismiss')) {
        const sync = this.currentCoreSyncState();
        if (sync.dismissKey) this.coreSyncDismissedKey = sync.dismissKey;
        this.renderCoreSyncBanner();
        return;
      }
      if (target.hasAttribute('data-core-notice-dismiss')) {
        clearTimeout(this.coreRestartNoticeTimer);
        this.coreRestartNoticeTimer = undefined;
        this.coreRestartBannerNotice = undefined;
        this.renderCoreSyncBanner();
        return;
      }
      if (target.dataset.copyRestartCmd) {
        const cmd = target.dataset.copyRestartCmd;
        void navigator.clipboard?.writeText(cmd).catch(() => undefined);
        target.textContent = '已复制';
        return;
      }
      if (target.hasAttribute('data-switch-core')) {
        this.railPopover = null;
        this.renderRailState();
        this.guardWorkbenchUnsaved(() => this.onSignOut(), {
          desc: '切换核心前是否保存以下文件的修改？',
          saveLabel: '保存并切换',
        });
        return;
      }
      if (target.hasAttribute('data-attach')) {
        const fileInput = target.closest('.cockpit-composer')?.querySelector<HTMLInputElement>('[data-attach-input]')
          ?? target.closest('[data-composer-add-wrap]')?.querySelector<HTMLInputElement>('[data-attach-input]')
          ?? target.parentElement?.querySelector<HTMLInputElement>('[data-attach-input]');
        if (this.composerAddPopover) this.closeComposerAddPopover();
        if (fileInput && !fileInput.disabled) fileInput.click();
        return;
      }
      if (target.dataset.attachmentRemove) { const scope = this.composerScope(target); if (scope) this.attachments.remove(scope, target.dataset.attachmentRemove); return; }
      if (target.dataset.attachmentOpen) { this.openAttachment(target.dataset.attachmentOpen, target.dataset.attachmentName ?? ''); return; }
      if (target.dataset.attachmentDownload) { void this.downloadAttachment(target.dataset.attachmentDownload, target.dataset.attachmentName ?? '附件', target as HTMLButtonElement); return; }
      if (target.hasAttribute('data-attachment-viewer-close')) { this.imageViewerSeq++; target.closest('dialog')?.close(); return; }
      if (target.hasAttribute('data-wb-open-root')) { void this.openWorkbenchRootWithTree(target); return; }
      if (target.hasAttribute('data-wb-toggle-tree')) { this.toggleWorkbenchTree(); return; }
      if (target.hasAttribute('data-wb-dlg-open-outline')) {
        const active = activeWorkbenchTab(this.workbench);
        if (active?.kind === 'delegation' && !this.wbDlgOutlineOpen) {
          this.wbDlgOutlineOpen = true;
          this.renderWorkbenchTree();
          const drawer = this.root.querySelector<HTMLElement>('[data-session-delegation]');
          if (drawer && !drawer.hidden) this.renderDelegationWorkbench(drawer, active);
        }
        return;
      }
      if (target.dataset.wbDlgJumpRound !== undefined) {
        const roundNum = target.dataset.wbDlgJumpRound;
        const shell = this.root.querySelector<HTMLElement>('[data-session-delegation] [data-wb-delegation]');
        const scrollEl = shell?.querySelector<HTMLElement>('[data-wb-dlg-scroll]');
        const roundEl = scrollEl?.querySelector<HTMLElement>(`[data-round="${CSS.escape ? CSS.escape(roundNum) : roundNum}"]`);
        if (roundEl) {
          roundEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          for (const btn of shell!.querySelectorAll<HTMLElement>('[data-wb-dlg-jump-round]')) {
            btn.classList.toggle('is-active', btn.dataset.wbDlgJumpRound === roundNum);
          }
        }
        return;
      }
      if (target.hasAttribute('data-wb-tree-refresh')) { void this.loadWorkbenchTree(false); return; }
      if (target.dataset.wbTreeScope === 'all' || target.dataset.wbTreeScope === 'changed') {
        const nextOnlyChanged = target.dataset.wbTreeScope === 'changed';
        if (nextOnlyChanged !== this.wbTreeOnlyChanged) {
          this.wbTreeOnlyChanged = nextOnlyChanged;
          this.renderWorkbenchTree();
          void this.loadWorkbenchTree(false);
        }
        return;
      }
      if (target.dataset.wbTreeDir !== undefined) {
        const dirPath = target.dataset.wbTreeDir;
        if (this.wbTreeCollapsedDirs.has(dirPath)) this.wbTreeCollapsedDirs.delete(dirPath);
        else this.wbTreeCollapsedDirs.add(dirPath);
        this.renderWorkbenchTree();
        return;
      }
      if (target.dataset.wbTreeFile !== undefined) {
        void this.openFile({ path: target.dataset.wbTreeFile }, target);
        return;
      }
      if (target.hasAttribute('data-wb-save')) {
        const active = activeWorkbenchTab(this.workbench);
        if (active?.kind === 'file') void this.saveFileTab(active.id);
        return;
      }
      if (target.hasAttribute('data-wb-toggle-autosave')) { this.toggleWorkbenchAutoSave(); return; }
      if (target.hasAttribute('data-wb-undo')) { this.editorHost?.undo(); return; }
      if (target.hasAttribute('data-wb-redo')) { this.editorHost?.redo(); return; }
      if (target.hasAttribute('data-wb-conflict-diff')) { this.toggleConflictDiff(); return; }
      if (target.hasAttribute('data-wb-conflict-reload')) { this.reloadFromConflict(); return; }
      if (target.hasAttribute('data-wb-conflict-overwrite')) { this.overwriteConflict(); return; }
      if (target.hasAttribute('data-wb-reload-external')) { void this.reloadExternalFileUpdate(); return; }
      if (target.hasAttribute('data-wb-quote-selection')) { this.quoteSelectedLinesToComposer(); return; }
      if (target.hasAttribute('data-wb-unsaved-save') && this.confirmDialog?.kind === 'workbench-unsaved') {
        void this.confirmWorkbenchUnsavedSaveAndClose();
        return;
      }
      if (target.hasAttribute('data-wb-unsaved-discard') && this.confirmDialog?.kind === 'workbench-unsaved') {
        this.confirmWorkbenchUnsavedDiscard();
        return;
      }
      if (target.dataset.wbTabClose !== undefined) { event.stopPropagation(); this.closeWorkbenchTabById(target.dataset.wbTabClose); return; }
      if (target.dataset.wbTab !== undefined) { this.activateWorkbenchTab(target.dataset.wbTab); return; }
      if (target.hasAttribute('data-wb-maximize')) { this.toggleWorkbenchMaximize(); return; }
      if (target.hasAttribute('data-wb-close')) { this.closeWorkbench(); return; }
      if (target.hasAttribute('data-wb-toggle-diff')) { void this.toggleFileDiffMode(); return; }
      if (target.dataset.wbDiffMode === 'unified' || target.dataset.wbDiffMode === 'split') { this.setFileDiffMode(target.dataset.wbDiffMode); return; }
      if (target.hasAttribute('data-wb-find')) { this.editorHost?.openSearch(); return; }
      if (target.hasAttribute('data-wb-open-menu-toggle')) {
        this.wbOpenMenuOpen = !this.wbOpenMenuOpen;
        if (this.wbOpenMenuOpen) this.ensureExternalApps();
        this.renderFile();
        return;
      }
      if (target.dataset.wbOpenApp) {
        const app = target.dataset.wbOpenApp as ExternalFileApp;
        void this.openFileWithApp(app);
        return;
      }
      if (target.dataset.fileOpenPath !== undefined) { void this.openFile({ path: target.dataset.fileOpenPath }, target); return; }
      if (target.hasAttribute('data-file-close')) { this.closeFile(); return; }
      if (target.dataset.fileNative) { void this.openFileWithApp(target.dataset.fileNative === 'reveal' ? 'finder' : 'default'); return; }
      if (target.hasAttribute('data-file-rendered')) {
        const rendered = target.dataset.fileRendered === 'true';
        this.updateActiveFileTab(tab => ({ ...tab, rendered }));
        return;
      }
      if (target.dataset.fileImageZoom !== undefined) { this.openFileImage(target.dataset.fileImageZoom); return; }
      if (target.hasAttribute('data-factory')) {
        this.guardWorkbenchUnsaved(() => this.onFactory(), {
          desc: '离开驾驶舱前是否保存以下文件的修改？',
          saveLabel: '保存并离开',
        });
        return;
      }
      if (target.hasAttribute('data-archived-load-more')) { void this.loadMoreArchivedSessions(); return; }
      if (target.hasAttribute('data-new-session')) { this.requestSelect(); return; }
      if (target.dataset.session) { this.requestSelect(target.dataset.session); return; }
      if (target.dataset.sessionSource) { this.focusTask(target.dataset.sessionSource); return; }
      if (target.dataset.sessionHandoffAgent) { this.handoff(target.dataset.sessionHandoffAgent, Number(target.dataset.handoffAttempt), Number(target.dataset.handoffRound)); return; }
      if (target.hasAttribute('data-jump')) { this.openPalette(); return; }
      if (target.dataset.jumpSession) {
        const palette = this.root.querySelector<HTMLDialogElement>('[data-session-palette]');
        palette?.close?.();
        palette?.removeAttribute('open');
        this.requestSelect(target.dataset.jumpSession);
        return;
      }
      if (target.hasAttribute('data-cockpit-disconnect')) {
        this.guardWorkbenchUnsaved(() => {
          void deleteToken(this.client.baseUrl).then(() => this.onSignOut());
        }, {
          desc: '断开连接前是否保存以下文件的修改？',
          saveLabel: '保存并断开',
        });
        return;
      }
      if (target.dataset.projectNew) {
        // 按钮在 <summary> 里：不让它顺带折叠 / 展开项目组
        event.preventDefault();
        event.stopPropagation();
        if (!this.online || this.busy) return;
        if (cockpitProjects(this.data).find(project => project.id === target.dataset.projectNew)?.pathExists === false) return;
        this.newSessionIn(target.dataset.projectNew);
        return;
      }
      if (target.hasAttribute('data-add-project')) { void this.addProjects(); return; }
      if (target.dataset.projectMenuToggle) {
        event.preventDefault();
        event.stopPropagation();
        const projectId = target.dataset.projectMenuToggle;
        const projectName = target.dataset.projectMenuName || projectId;
        if (this.projectMenu?.projectId === projectId) {
          this.closeProjectMenu();
          return;
        }
        this.closeContextMenu();
        const rect = target.getBoundingClientRect();
        this.projectMenu = { projectId, projectName, x: Math.round(rect.left), y: Math.round(rect.bottom + 4) };
        this.projectMenuKey = '';
        this.renderProjectMenu();
        return;
      }
      if (target.dataset.projectMenuAction) {
        const menuState = this.projectMenu;
        const action = target.dataset.projectMenuAction as 'new-session' | 'cleanup-worktrees' | 'relocate' | 'reveal' | 'terminal' | 'rename' | 'settings' | 'remove';
        this.closeProjectMenu();
        if (menuState && action !== 'new-session' && action !== 'cleanup-worktrees') {
          this.runProjectMenuAction(action, menuState.projectId, menuState.projectName);
          return;
        }
        if (!menuState) return;
        if (action === 'new-session') {
          this.newSessionIn(menuState.projectId);
        } else if (action === 'cleanup-worktrees') {
          this.openProjectCleanupDialog(menuState.projectId, menuState.projectName);
        }
        return;
      }
      if (target.hasAttribute('data-project-remove-confirm') && this.confirmDialog?.kind === 'project-remove') {
        void this.submitProjectRemove();
        return;
      }
      if (target.dataset.projectRemoveOpen && this.confirmDialog?.kind === 'project-remove') {
        const id = target.dataset.projectRemoveOpen;
        this.closeConfirmDialog();
        this.requestSelect(id);
        return;
      }
      if (target.hasAttribute('data-project-cleanup-run') && this.confirmDialog?.kind === 'project-cleanup') {
        void this.runProjectCleanupDialog();
        return;
      }
      if (target.hasAttribute('data-project-cleanup-refresh') && this.confirmDialog?.kind === 'project-cleanup') {
        this.openProjectCleanupDialog(this.confirmDialog.projectId, this.confirmDialog.projectName);
        return;
      }
      if (target.dataset.contextAction) {
        const workItemId = this.contextMenu?.workItemId;
        const action = target.dataset.contextAction as 'archive' | 'unarchive' | 'delete' | 'unload-worktree' | 'rehydrate-worktree' | 'toggle-pin' | 'local-to-worktree';
        this.closeContextMenu();
        const item = workItemId ? this.data?.items.find(candidate => candidate.workItem.id === workItemId) : undefined;
        if (!item) return;
        if (action === 'archive') this.requestArchiveSession(item);
        else if (action === 'unarchive') void this.archiveSession(item.workItem.id, false);
        else if (action === 'unload-worktree') void this.unloadWorktree(item.workItem.id);
        else if (action === 'rehydrate-worktree') void this.rehydrateWorktree(item.workItem.id);
        else if (action === 'toggle-pin') void this.pinWorktree(item.workItem.id, !isWorktreePinned(item));
        else if (action === 'local-to-worktree') this.openLocalToWorktreeDialog(item);
        else if (action === 'delete') this.openDeleteConfirm(item);
        return;
      }
      if (target.hasAttribute('data-confirm-cancel')) { this.cancelConfirmDialog(); return; }
      if (target.hasAttribute('data-confirm-archive') && this.confirmDialog?.kind === 'archive-running') {
        const workItemId = this.confirmDialog.item.workItem.id;
        this.closeConfirmDialog();
        void this.archiveSession(workItemId, true);
        return;
      }
      if (target.hasAttribute('data-confirm-delete') && this.confirmDialog?.kind === 'delete') {
        const dialog = this.root.querySelector<HTMLDialogElement>('[data-session-confirm]');
        const removeWorktree = dialog?.querySelector<HTMLInputElement>('[data-confirm-remove-worktree]')?.checked ?? this.confirmDialog.removeWorktree;
        this.confirmDialog.removeWorktree = removeWorktree;
        const { item } = this.confirmDialog;
        this.closeConfirmDialog();
        void this.deleteSession(item.workItem.id, removeWorktree);
        return;
      }
      if (target.hasAttribute('data-apply-conflict-branch') && this.confirmDialog?.kind === 'apply-conflict') {
        const { item } = this.confirmDialog;
        this.openCreateBranchDialog(item);
        return;
      }
      if (target.hasAttribute('data-confirm-discard-snapshot') && this.confirmDialog?.kind === 'discard-snapshot') {
        const { item } = this.confirmDialog;
        this.closeConfirmDialog();
        void this.discardArchivedSnapshot(item.workItem.id);
        return;
      }
      if (target.hasAttribute('data-session-unarchive') && this.current) {
        const id = this.current.workItem.id;
        void this.archiveSession(id, false);
        return;
      }
      if (target.hasAttribute('data-session-rehydrate') && this.current) {
        const id = this.current.workItem.id;
        void this.rehydrateWorktree(id);
        return;
      }
      if (target.hasAttribute('data-session-worktree-apply') && this.current) {
        this.sessionMoreMenuOpen = false;
        void this.applyWorktree(this.current);
        return;
      }
      if (target.hasAttribute('data-session-worktree-branch') && this.current) {
        this.sessionMoreMenuOpen = false;
        this.openCreateBranchDialog(this.current);
        return;
      }
      if (target.hasAttribute('data-session-local-to-worktree') && this.current) {
        this.sessionMoreMenuOpen = false;
        this.openLocalToWorktreeDialog(this.current);
        return;
      }
      if (target.hasAttribute('data-session-discard-snapshot') && this.current) {
        this.openDiscardSnapshotConfirm(this.current);
        return;
      }
      if (target.hasAttribute('data-worktree-notice-dismiss')) {
        this.worktreeNotice = undefined;
        this.render();
        return;
      }
      if (target.hasAttribute('data-session-pin-toggle') && this.current) {
        this.sessionMoreMenuOpen = false;
        const item = this.current;
        void this.pinWorktree(item.workItem.id, !isWorktreePinned(item));
        return;
      }
      if (target.hasAttribute('data-session-park') && this.current) {
        this.sessionMoreMenuOpen = false;
        const item = this.current;
        void this.parkCurrentSession(item);
        return;
      }
      if (target.hasAttribute('data-session-accept') && this.current) {
        const item = this.current;
        void this.runGuardedLifecycleAction(item.workItem.id, '验收通过', async stop => {
          await this.client.acceptSession(item.stage.id, item.stage.attempts, stop ? { stopActiveDelegations: true } : undefined);
        });
      }
      if (target.hasAttribute('data-session-diff-open')) {
        if (this.sessionOverviewOpen) { this.sessionOverviewOpen = false; this.render(); }
        void this.openDiff(undefined, undefined, this.root.querySelector<HTMLElement>('[data-session-overview-toggle]') ?? target);
      }
      if (target.hasAttribute('data-session-diff-round')) {
        const dlgShell = target.closest<HTMLElement>('[data-wb-delegation]');
        if (dlgShell?.dataset.wbDelegation) {
          void this.openDelegationDiffTab(dlgShell.dataset.wbDelegation, target.dataset.sessionDiffRoundFile || undefined, target);
        } else {
          void this.openDiff(Number(target.dataset.sessionDiffRound), target.dataset.sessionDiffRoundFile || undefined, target);
        }
      }
      if (target.hasAttribute('data-session-diff-file')) {
        const file = this.diff?.current?.files[Number(target.dataset.sessionDiffFile)]?.path;
        if (file !== undefined) {
          const active = activeWorkbenchTab(this.workbench);
          if (active?.kind === 'diff' && active.delegationId) void this.openDelegationDiffTab(active.delegationId, file);
          else void this.openDiff(this.diffRound, file);
        }
      }
      if (target.dataset.dlgOpen) {
        if (target.classList.contains('dlg-inspect-btn') && target.getAttribute('aria-expanded') === 'true') {
          this.closeDelegationWorkbench();
          return;
        }
        if (this.sessionOverviewOpen) { this.sessionOverviewOpen = false; this.render(); }
        void this.openDelegationTab(target.dataset.dlgOpen, target);
        return;
      }
      if (target.dataset.nativeSubagentOpen) {
        if (this.sessionOverviewOpen) { this.sessionOverviewOpen = false; this.render(); }
        this.openNativeSubagentTab(target.dataset.nativeSubagentOpen);
        return;
      }
      if (target.dataset.dlgDiff) { void this.openDelegationDiffTab(target.dataset.dlgDiff, undefined, target); return; }
      if (target.dataset.dlgCancel) { void this.cancelDelegationAction(target.dataset.dlgCancel); return; }
      if (target.dataset.dlgReassign && target.dataset.dlgTarget) { void this.reassignDelegationAction(target.dataset.dlgReassign, target.dataset.dlgTarget); return; }
      if (target.dataset.dlgStartApprove && target.dataset.dlgId) {
        const allow = target.dataset.dlgStartApprove === 'allow';
        const dlgId = target.dataset.dlgId;
        const card = target.closest('[data-dlg-write-gate], [data-approval-card], [data-dlg-bubble-approval]');
        const noteEl = card?.querySelector<HTMLTextAreaElement>('[data-approval-message]');
        const reason = noteEl?.value.trim() || undefined;
        void this.action(async () => {
          await this.client.resolveDelegationStartApproval(dlgId, allow, reason);
        });
        return;
      }
      if (target.dataset.dlgApprove && target.dataset.approvalId && target.dataset.childStageId) {
        const decision = target.dataset.dlgApprove === 'allow' ? 'allow' : 'deny';
        const attempt = Number(target.dataset.childAttempt ?? '1') || 1;
        void this.decideChildApproval(
          target.dataset.childStageId,
          target.dataset.approvalId,
          decision,
          attempt,
          target.closest('[data-question-card], [data-approval-card], [data-dlg-bubble-approval]'),
        );
        return;
      }
      if (target.dataset.sidebarToggleChildren) {
        const parentId = target.dataset.sidebarToggleChildren;
        if (this.expandedSidebarChildren.has(parentId)) this.expandedSidebarChildren.delete(parentId);
        else this.expandedSidebarChildren.add(parentId);
        this.render();
        return;
      }
      if (target.dataset.sidebarOpenDlg && target.dataset.parentId) {
        const parentId = target.dataset.parentId;
        const dlgId = target.dataset.sidebarOpenDlg;
        this.requestSelect(parentId, {
          onAfterSelect: () => { void this.openDelegationTab(dlgId, target); },
        });
        return;
      }
      if (target.hasAttribute('data-collab-timeline-open')) {
        if (this.sessionOverviewOpen) { this.sessionOverviewOpen = false; this.render(); }
        this.openCollabTimelineTab();
        return;
      }
      if (target.dataset.collabOpenPopover) {
        const scope = target.dataset.collabOpenPopover === 'new' ? 'new' : 'session';
        this.collabPopoverScope = this.collabPopoverScope === scope ? null : scope;
        this.collabFocusedReviewerSlot = null;
        if (this.collabPopoverScope) {
          this.closeComposerAddPopover();
          void this.ensureCollabPresetsLoaded();
        }
        if (scope === 'new') this.syncNewCollabControl();
        else if (this.current) this.renderSession(this.current);
        else this.render();
        return;
      }
      if (target.dataset.collabPresetPick && target.dataset.collabScope) {
        const scope = target.dataset.collabScope === 'new' ? 'new' : 'session';
        this.applyCollabPreset(scope, target.dataset.collabPresetPick);
        return;
      }
      if (target.dataset.collabDismissMissed && this.current) {
        const roundNum = Number(target.dataset.collabDismissMissed);
        if (Number.isInteger(roundNum) && roundNum > 0) {
          this.dismissedMissedReviewRounds.add(`${this.current.workItem.id}:${this.current.stage.attempts}:${roundNum}`);
          this.renderSession(this.current);
        }
        return;
      }
      if (target.dataset.collabStrategy && target.dataset.collabScope) {
        const scope = target.dataset.collabScope === 'new' ? 'new' : 'session';
        const strategy = normalizeCollaborationStrategyUi(target.dataset.collabStrategy);
        this.updateCollabStrategy(scope, strategy);
        return;
      }
      if (target.dataset.collabScopeOpt && target.dataset.collabScope) {
        const scope = target.dataset.collabScope === 'new' ? 'new' : 'session';
        const nextScope: CollaborationStrategyScope = target.dataset.collabScopeOpt === 'session' ? 'session' : 'turn';
        this.updateCollabStrategyScope(scope, nextScope);
        return;
      }
      if (target.dataset.collabClearTurn) {
        const scope = target.dataset.collabClearTurn === 'new' ? 'new' : 'session';
        this.clearCollabTurnOverride(scope);
        return;
      }
      if (target.dataset.collabReviewerEffort && target.dataset.effortValue) {
        const scope = target.dataset.collabReviewerEffort === 'new' ? 'new' : 'session';
        const slotIndex = Math.max(0, Number(target.dataset.reviewerSlot) || 0);
        const effortVal = target.dataset.effortValue;
        this.updateCollabReviewerSlot(scope, slotIndex, prev => {
          const next: CollaborationReviewerSpec = { ...prev };
          if (effortVal === 'default') delete next.effort;
          else next.effort = effortVal;
          return next;
        });
        return;
      }
      if (target.dataset.collabDispatchPreset && this.current) {
        if (this.sessionOverviewOpen) { this.sessionOverviewOpen = false; this.render(); }
        const item = this.current;
        const preset = target.dataset.collabDispatchPreset === 'dual_review' ? 'dual_review' : 'verify';
        const roundRaw = Number(target.dataset.collabDispatchRound);
        const roundNumber = Number.isInteger(roundRaw) && roundRaw > 0 ? roundRaw : undefined;
        void this.action(async () => {
          await this.client.dispatchStageDelegations(item.stage.id, {
            preset,
            ...(roundNumber ? { roundNumber } : {}),
          });
        });
        return;
      }
      if (target.dataset.collabNudgeEnable) {
        const scope = target.dataset.collabNudgeEnable === 'new' ? 'new' : 'session';
        if (scope === 'new') {
          this.newCollabEnabled = true;
          this.syncNewCollabControl();
        } else if (this.current) {
          this.mutateSessionCollabPolicy(this.current, { enabled: true });
        }
        return;
      }
      if (target.dataset.collabInsertSkill && target.dataset.collabScope) {
        const skill = target.dataset.collabInsertSkill;
        const scope = target.dataset.collabScope === 'new' ? 'new' : 'session';
        const strategy: CollaborationStrategy = skill === 'collab-dual-review' ? 'dual_review' : 'verify';
        this.updateCollabStrategy(scope, strategy, 'turn');
        return;
      }
      if (target.dataset.collabPause && this.current) {
        const item = this.current;
        const paused = target.dataset.collabPause === 'true';
        void this.action(async () => { await this.client.pauseStageCollaboration(item.stage.id, paused); });
        return;
      }
      if (target.dataset.collabExtend && this.current) {
        const item = this.current;
        const delta = Math.max(1, Number(target.dataset.collabExtend) || 6);
        void this.action(async () => { await this.client.extendStageCollaborationLimit(item.stage.id, delta, true); });
        return;
      }
      if (target.hasAttribute('data-collab-cancel-all') && this.current) {
        const active = (this.current.session.collaboration?.delegations ?? []).filter(d => isActiveDelegationStatus(d.status));
        if (active.length) {
          void this.action(async () => {
            for (const d of active) {
              if (d.task) await this.client.controlDelegation(d.id, { action: 'cancel', revision: d.task.revision, runNo: d.task.runNo, attemptNo: d.task.attemptNo, requestId: globalThis.crypto.randomUUID() });
              else await this.client.cancelDelegation(d.id, '用户在协作停靠条取消全部子任务');
            }
          });
        }
        return;
      }
      if (target.hasAttribute('data-collab-guard-proceed') && this.pendingActiveDelegationsGuard) {
        const retry = this.pendingActiveDelegationsGuard.retry;
        this.pendingActiveDelegationsGuard = undefined;
        void retry();
        return;
      }
      if (target.hasAttribute('data-collab-guard-dismiss') && this.pendingActiveDelegationsGuard) {
        this.pendingActiveDelegationsGuard = undefined;
        this.render();
        return;
      }
      if (target.dataset.sessionDiffView) {
        const mode: PatchDiffViewMode = target.dataset.sessionDiffView === 'split' ? 'split' : 'unified';
        const active = activeWorkbenchTab(this.workbench);
        if (active?.kind === 'diff' && active.viewMode !== mode) {
          this.setWorkbenchState({
            ...this.workbench,
            tabs: this.workbench.tabs.map(tab => tab.kind === 'diff' && tab.id === active.id ? { ...tab, viewMode: mode } : tab),
          });
        }
        return;
      }
      if (target.hasAttribute('data-session-diff-files-toggle')) {
        const active = activeWorkbenchTab(this.workbench);
        if (active?.kind === 'diff') {
          this.setWorkbenchState({
            ...this.workbench,
            tabs: this.workbench.tabs.map(tab => tab.kind === 'diff' && tab.id === active.id ? { ...tab, filesCollapsed: !tab.filesCollapsed } : tab),
          });
        }
        return;
      }
      if (target.hasAttribute('data-session-diff-expand')) {
        this.diffExpanded = true;
        const active = activeWorkbenchTab(this.workbench);
        if (active?.kind === 'diff') {
          this.workbench = {
            ...this.workbench,
            tabs: this.workbench.tabs.map(tab => tab.kind === 'diff' && tab.id === active.id ? { ...tab, expanded: true } : tab),
          };
        }
        const drawer = this.root.querySelector<HTMLElement>('[data-session-diff]');
        if (drawer) this.renderDiff(drawer, active?.kind === 'diff' ? { ...active, expanded: true } : undefined);
      }
      if (target.hasAttribute('data-session-diff-close')) this.closeDiff();
      if (target.dataset.systemEventDismiss && this.current) {
        this.dismissSystemEvent(this.current.workItem.id, target.dataset.systemEventDismiss);
        return;
      }
      if (target.dataset.userMsgToggle && this.current) {
        const set = this.expandedUserMsgs.get(this.current.workItem.id) ?? new Set<string>();
        const key = target.dataset.userMsgToggle;
        if (set.has(key)) set.delete(key); else set.add(key);
        this.expandedUserMsgs.set(this.current.workItem.id, set);
        this.logKey = ''; this.render();
        return;
      }
      if (target.dataset.diffCardToggle && this.current) {
        const roundNum = Number(target.dataset.diffCardToggle);
        const set = this.expandedDiffCards.get(this.current.workItem.id) ?? new Set<number>();
        if (set.has(roundNum)) set.delete(roundNum); else set.add(roundNum);
        this.expandedDiffCards.set(this.current.workItem.id, set);
        this.logKey = ''; this.render();
        return;
      }
      if (target.dataset.diffCardMore && this.current) {
        const roundNum = Number(target.dataset.diffCardMore);
        const set = this.showAllDiffCards.get(this.current.workItem.id) ?? new Set<number>();
        if (set.has(roundNum)) set.delete(roundNum); else set.add(roundNum);
        this.showAllDiffCards.set(this.current.workItem.id, set);
        this.logKey = ''; this.render();
        return;
      }
      if (target.hasAttribute('data-session-scroll-bottom')) {
        const log = this.root.querySelector<HTMLElement>('[data-session-log]');
        if (log) {
          const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          // 回到底部即恢复跟随：平滑滚动途中到达的新输出会直接贴底
          this.scrollKeeper(log).stickToBottom(!reduced);
          this.syncScrollBottomButton(log);
        }
        return;
      }
      if (target.hasAttribute('data-session-load-older') && this.current) {
        this.loadOlderRounds(this.current);
      }
      if (target.hasAttribute('data-session-output-expand') && this.current) {
        const stepId = target.dataset.sessionOutputExpand!;
        const inDelegationWb = Boolean(target.closest('[data-session-delegation]'));
        const activeWb = activeWorkbenchTab(this.workbench);
        const sourceItem = inDelegationWb
          ? (activeWb?.kind === 'delegation' ? activeWb.item : undefined)
          : this.current;
        const step = sourceItem?.session.rounds.flatMap(round => round.steps).find(candidate => candidate.id === stepId);
        const output = step?.output;
        const container = target.closest<HTMLElement>('[data-session-output]');
        const code = container?.querySelector('pre code');
        if (output !== undefined && container && code) {
          this.expandedOutputs.add(stepId);
          code.textContent = output;
          target.remove();
        }
      }
      if (target.hasAttribute('data-session-escape') && this.current) { this.escapeOptions = true; this.render(); }
      if (target.hasAttribute('data-session-escape-mode') && this.current) { this.sessionMoreMenuOpen = false; this.escapeOptions = false; void this.escapeToTerminal(this.current, target.dataset.sessionEscapeMode as 'now' | 'wait' | 'interrupt'); }
      if (target.hasAttribute('data-session-terminal') && this.current) void this.openTerminal(this.current);
      if (target.hasAttribute('data-session-resume') && this.current) { const item = this.current; void this.action(async () => { await this.client.resumeSession(item.workItem.id, item.stage.id, item.stage.attempts); }); }
      if (target.hasAttribute('data-session-restart') && this.current) { const item = this.current; void this.action(async () => { await this.client.restartSession(item.workItem.id, item.stage.id, item.stage.attempts); }); }
      if ((target.hasAttribute('data-round-retry') || target.dataset.roundRetrySwitch) && this.current) {
        const item = this.current;
        const attempt = Number(target.dataset.retryAttempt);
        const seq = Number(target.dataset.retrySeq);
        const kind = target.dataset.retryKind as 'inbox' | 'wakeup' | 'initial' | undefined;
        const inputId = target.dataset.retryInputId || undefined;
        const mode = (target.dataset.retryMode === 'continue' ? 'continue' : 'retry') as 'retry' | 'continue';
        const accountId = target.dataset.roundRetrySwitch || undefined;
        if (Number.isFinite(attempt) && Number.isFinite(seq) && kind) {
          void this.action(async () => {
            await this.client.retryStageInput(item.stage.id, {
              attempt,
              seq,
              kind,
              ...(inputId ? { inputId } : {}),
              mode,
              ...(accountId ? { accountId } : {}),
            });
          });
        }
      }
      if (target.dataset.roundEditResend && this.current) {
        const item = this.current;
        const roundNum = Number(target.dataset.roundEditResend);
        const round = item.session.rounds.find(r => r.number === roundNum);
        const text = round?.inputs.map(i => i.text).filter(Boolean).join('\n\n') ?? '';
        if (text) {
          const scope = item.workItem.id;
          this.drafts.set(scope, text);
          this.bumpSessionDraftRev(scope);
          const refs = this.getSessionRefs(scope);
          const liveInput = refs?.input ?? this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea');
          const liveEditor = refs ? refs.replyEditor : this.root.querySelector<HTMLElement>('[data-composer-editor="session"]');
          if (liveInput) liveInput.value = text;
          if (liveEditor) {
            setComposerValue(liveEditor, text, this.slashCtrl.skillsForScope('session'), { forceAll: true });
            resetComposerUndo(liveEditor, text);
            liveEditor.focus();
            setComposerSelection(liveEditor, text.length, text.length);
          } else {
            liveInput?.focus();
          }
          this.syncPrimaryButton();
        }
      }
      if (target.dataset.localRetry && this.current) {
        const item = this.current;
        const localId = target.dataset.localRetry;
        const scope = item.workItem.id;
        const list = this.optimisticInputs.get(scope);
        const entry = list?.find(e => e.localId === localId);
        if (entry && this.online) {
          delete entry.failedError;
          entry.attempt = item.stage.attempts;
          entry.at = new Date().toISOString();
          this.error = '';
          this.render();
          const retryAtts = entry.rawAttachments ?? [];
          const attIds = retryAtts.map(att => att.meta?.id).filter((id): id is string => Boolean(id));
          void (async () => {
            try {
              const agentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop ?? '';
              const catalog = entry.text.includes('/') && agentId
                ? await this.slashCtrl.resolveCatalog('session', agentId, item.workItem.projectId, item.stage.id, item.stage.attempts)
                : undefined;
              const matchedSkills = extractMatchedSkills(entry.text, catalog?.skills ?? []);
              const skillRefs = matchedSkills.map(skill => ({ name: skill.name, path: skill.entryFilePath }));
              const result = skillRefs.length
                ? await this.client.sendStageInput(item.stage.id, entry.text, attIds, skillRefs, entry.localId)
                : await this.client.sendStageInput(item.stage.id, entry.text, attIds, [], entry.localId);
              if (retryAtts.length) this.attachments.release(retryAtts);
              if (this.lifetime.signal.aborted) return;
              if (result && typeof result.seq === 'number') entry.seq = result.seq;
              await this.refresh();
            } catch (error) {
              if (this.lifetime.signal.aborted) return;
              entry.failedError = /fetch|network|load failed|timeout|econn|offline/i.test(String((error as Error)?.message ?? ''))
                ? '网络异常，送达状态未确认'
                : String((error as Error)?.message ?? '发送失败');
              this.render();
            }
          })();
        }
      }
      if (target.dataset.localEdit && this.current) {
        const item = this.current;
        const localId = target.dataset.localEdit;
        const scope = item.workItem.id;
        const list = this.optimisticInputs.get(scope);
        const entry = list?.find(e => e.localId === localId);
        if (entry) {
          const rest = list!.filter(e => e.localId !== localId);
          if (rest.length) this.optimisticInputs.set(scope, rest);
          else this.optimisticInputs.delete(scope);
          if (entry.rawAttachments?.length) this.attachments.restore(scope, entry.rawAttachments);
          if (entry.text) {
            this.drafts.set(scope, entry.text);
            this.bumpSessionDraftRev(scope);
            const refs = this.getSessionRefs(scope);
            const liveInput = refs?.input ?? this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea');
            const liveEditor = refs ? refs.replyEditor : this.root.querySelector<HTMLElement>('[data-composer-editor="session"]');
            if (liveInput) liveInput.value = entry.text;
            if (liveEditor) {
              setComposerValue(liveEditor, entry.text, this.slashCtrl.skillsForScope('session'), { forceAll: true });
              resetComposerUndo(liveEditor, entry.text);
              liveEditor.focus();
            }
          }
          this.render();
        }
      }
      if (target.hasAttribute('data-session-switch-toggle')) { this.toggleHandoffPalette(); return; }
      if (target.dataset.handoffMode === 'inplace' || target.dataset.handoffMode === 'fork') { this.setHandoffPaletteMode(target.dataset.handoffMode); return; }
      if (target.dataset.handoffAgent) { this.setHandoffPaletteAgent(target.dataset.handoffAgent); return; }
      if (target.dataset.handoffModel) { this.setHandoffPaletteModel(target.dataset.handoffModel); return; }
      if (target.hasAttribute('data-handoff-reset')) { this.resetHandoffPaletteDefaults(); return; }
      if (target.hasAttribute('data-handoff-custom-open')) { this.openHandoffCustomModel(); return; }
      if (target.hasAttribute('data-handoff-custom-confirm')) { this.confirmHandoffCustomModel(); return; }
      if (target.hasAttribute('data-handoff-custom-cancel')) { this.cancelHandoffCustomModel(); return; }
      if (target.hasAttribute('data-handoff-arm')) { this.armHandoffFromPalette(); return; }
      if (target.hasAttribute('data-handoff-commit')) { this.commitHandoffFromPalette(); return; }
      if (target.hasAttribute('data-session-switch-edit') && this.current) { this.openHandoffPalette(this.current); return; }
      if (target.hasAttribute('data-session-switch-cancel')) { this.disarmSwitch(); return; }
      if (target.hasAttribute('data-session-switch-dequeue') && this.current) { this.cancelQueuedSwitch(this.current); return; }
      if (target.hasAttribute('data-context-dismiss')) {
        this.dismissedThresholds.add(target.dataset.contextDismiss!);
        if (this.current) this.renderContextThreshold(this.current, this.root.querySelector<HTMLElement>('[data-session-threshold]')!);
      }
      if (target.hasAttribute('data-context-compact') && this.current) {
        const item = this.current;
        void this.action(async () => { await this.client.runStageCommand(item.stage.id, item.stage.attempts, 'compact'); });
      }
      if (target.hasAttribute('data-context-fork') && this.current) {
        const item = this.current;
        void this.runGuardedLifecycleAction(item.workItem.id, '压缩新建上下文', async stop => {
          await this.client.forkSessionSummary(
            item.stage.id,
            item.stage.attempts,
            { requestId: globalThis.crypto.randomUUID() },
            stop ? { stopActiveDelegations: true } : undefined,
          );
          await this.refresh();
        });
      }
      // 圆形按钮作为普通按钮时（打断 / 取消排队的交接）在这里处理；发送、追加与交接走表单提交
      if (target.hasAttribute('data-session-primary') && target.getAttribute('type') === 'button' && this.current) {
        const item = this.current;
        if (target.dataset.mode === 'interrupt') void this.action(async () => { await this.client.stageTakeover(item.stage.id, 'interrupt', item.stage.attempts); });
        if (target.dataset.mode === 'switch-queued') this.cancelQueuedSwitch(item);
      }
      if (target.dataset.goalContToggle && this.current) {
        const roundNum = Number(target.dataset.goalContToggle);
        if (Number.isInteger(roundNum) && roundNum > 0) {
          const scope = this.current.workItem.id;
          const set = this.expandedGoalContRounds.get(scope) ?? new Set<number>();
          if (set.has(roundNum)) set.delete(roundNum);
          else set.add(roundNum);
          if (set.size) this.expandedGoalContRounds.set(scope, set);
          else this.expandedGoalContRounds.delete(scope);
          this.render();
        }
        return;
      }
      if (target.hasAttribute('data-goal-expand') && this.current?.session.goal) {
        const scope = this.current.workItem.id;
        const focusBudget = target.hasAttribute('data-goal-expand-focus-budget');
        const next = focusBudget ? true : !this.goalExpanded.get(scope);
        this.goalExpanded.set(scope, next);
        if (!next) {
          this.goalEditing.delete(scope);
          this.goalConfirmAgyClear.delete(scope);
        }
        this.render();
        if (focusBudget) {
          this.root.querySelector<HTMLInputElement>('[data-goal-raise-input]')?.focus();
        }
        return;
      }
      if (target.hasAttribute('data-goal-clear') && this.current?.session.goal) {
        void this.submitClearGoal(this.current, false);
        return;
      }
      if (target.hasAttribute('data-goal-clear-confirm') && this.current?.session.goal) {
        void this.submitClearGoal(this.current, true);
        return;
      }
      if (target.hasAttribute('data-goal-clear-cancel') && this.current) {
        this.goalConfirmAgyClear.delete(this.current.workItem.id);
        this.goalNotices.delete(this.current.workItem.id);
        this.render();
        return;
      }
      if (target.hasAttribute('data-goal-pause') && this.current?.session.goal) {
        void this.submitPauseGoal(this.current);
        return;
      }
      if (target.hasAttribute('data-goal-resume') && this.current?.session.goal) {
        void this.submitResumeGoal(this.current);
        return;
      }
      if (target.hasAttribute('data-goal-edit-open') && this.current?.session.goal) {
        const scope = this.current.workItem.id;
        const goal = this.current.session.goal;
        this.goalExpanded.set(scope, true);
        this.goalEditing.set(scope, {
          objective: goal.objective,
          tokenBudget: formatBudgetForInput(goal.tokenBudget),
        });
        this.goalNotices.delete(scope);
        this.render();
        this.root.querySelector<HTMLTextAreaElement>('[data-goal-edit-objective]')?.focus();
        return;
      }
      if (target.hasAttribute('data-goal-edit-cancel') && this.current) {
        this.goalEditing.delete(this.current.workItem.id);
        this.goalNotices.delete(this.current.workItem.id);
        this.render();
        return;
      }
      if (target.dataset.goalSwitchMode && this.current) {
        const mode = permissionModes.find(value => value === target.dataset.goalSwitchMode);
        if (mode && this.online && !this.busy) {
          const item = this.current;
          void this.action(async () => {
            await this.client.setSessionPermissionMode(item.stage.id, item.stage.attempts, mode);
          });
        }
        return;
      }
      if (target.hasAttribute('data-new-model-confirm')) { this.confirmNewCustomModel(); return; }
      if (target.hasAttribute('data-new-model-cancel')) { this.cancelNewCustomModel(); return; }
      if (target.hasAttribute('data-session-model-confirm')) { this.confirmSessionCustomModel(); return; }
      if (target.hasAttribute('data-session-model-cancel')) { this.cancelSessionCustomModel(); return; }
      if (target.dataset.approval && this.current) {
        const item = this.current;
        const decision = target.dataset.decision as 'allow' | 'deny';
        const escalateMode = target.dataset.escalateMode as import('../types.js').UnifiedPermissionMode | undefined;
        const card = target.closest<HTMLElement>('[data-approval-card]');
        const questions = item.session.approvals.find(request => request.id === target.dataset.approval)?.questions;
        if (questions?.length && card) {
          const { answers, missing } = readQuestionAnswers(card, questions);
          if (decision === 'allow' && missing.length) { this.error = `请回答「${missing[0]}」`; this.render(); return; }
          void this.action(async () => {
            await this.client.decideStageApproval(item.stage.id, target.dataset.approval!, decision, item.stage.attempts, undefined, decision === 'allow' ? answers : undefined);
          });
          return;
        }
        const message = card?.querySelector<HTMLTextAreaElement>('[data-approval-message]')?.value.trim();
        if (decision === 'deny' && !message) { this.error = '请填写拒绝说明'; this.render(); return; }
        void this.action(async () => {
          await this.client.decideStageApproval(item.stage.id, target.dataset.approval!, decision, item.stage.attempts, decision === 'deny' ? message : undefined);
          if (decision === 'allow' && escalateMode) {
            await this.client.setSessionPermissionMode(item.stage.id, item.stage.attempts, escalateMode);
          }
        });
      }
    }, { signal });
    this.root.addEventListener('input', event => {
      const targetEl = event.target as HTMLInputElement | null;
      if (targetEl?.hasAttribute?.('data-wb-dlg-input')) {
        const id = targetEl.closest<HTMLElement>('[data-wb-dlg-compose]')?.dataset.dlgId;
        if (id && targetEl.value) this.childDrafts.set(id, targetEl.value);
        else if (id) this.childDrafts.delete(id);
        return;
      }
      if (targetEl?.hasAttribute?.('data-agent-search')) {
        this.agentSearchQuery = targetEl.value;
        this.syncNewAgentControl();
        return;
      }
      if (targetEl?.hasAttribute?.('data-handoff-search')) {
        this.handoffSearchQuery = targetEl.value;
        if (this.current) {
          const refs = this.getSessionRefs(this.current.workItem.id);
          if (refs) this.renderSwitch(this.current, refs.switchSlot, refs.switchStrip, refs.handoffPaletteHost);
          const nextSearch = this.root.querySelector<HTMLInputElement>('[data-handoff-search]');
          if (nextSearch) {
            nextSearch.focus();
            const len = nextSearch.value.length;
            try { nextSearch.setSelectionRange(len, len); } catch { /* ignore */ }
          }
        }
        return;
      }
      const editor = (event.target as Element).closest?.<HTMLElement>('[data-composer-editor]');
      if (editor) {
        const scope = editor.dataset.composerEditor === 'new' ? 'new' : 'session';
        const skills = this.slashCtrl.skillsForScope(scope);
        const inputEvent = event as InputEvent;
        if (inputEvent.isComposing) {
          const val = readComposerValue(editor);
          syncMirrorTextarea(editor, val);
          if (scope === 'new') this.newGoal = val;
          else if (this.selected) {
            this.setSessionDraft(this.selected, val);
            this.syncPrimaryButton();
          }
          return;
        }
        const allowTokenSpacing = !inputEvent.inputType || inputEvent.inputType.startsWith('insert');
        const updated = this.slashCtrl.updateFromEditor(editor, scope, { allowTokenSpacing, skills });
        let val = updated.value;
        let sel = updated.selection;
        if (enforceComposerMaxLength(editor, skills, val)) {
          const clamped = this.slashCtrl.updateFromEditor(editor, scope, { allowTokenSpacing: false, skills });
          val = clamped.value;
          sel = clamped.selection;
        }
        const finalSel = sel ?? getComposerSelection(editor);
        recordComposerUndo(editor, val, finalSel.start, finalSel.end, true);
        if (scope === 'new') {
          this.syncNewCollabControl();
        } else if (this.current) {
          const refs = this.getSessionRefs(this.current.workItem.id);
          const slot = refs?.collabBar ?? this.root.querySelector<HTMLElement>('[data-session-collab-bar]');
          if (slot) {
            const wantNudge = /\/collab-(?:verify|dual-review)\b/i.test(val)
              && !this.current.session.collaboration?.policy.enabled
              && !this.current.workItem.archivedAt
              && this.current.session.state !== 'accepted';
            if ((slot.dataset.collabNudge === '1') !== wantNudge) {
              this.renderCollaborationBar(this.current, slot);
            }
          }
          this.syncPrimaryButton();
        }
        return;
      }
      const input = event.target as HTMLInputElement;
      if (input.hasAttribute('data-ended-search')) { this.endedQuery = input.value; this.render(); return; }
      if (input.hasAttribute('data-wb-tree-filter')) {
        this.wbTreeQuery = input.value;
        clearTimeout(this.wbTreeFilterTimer);
        this.wbTreeFilterTimer = setTimeout(() => {
          this.wbTreeFilterTimer = undefined;
          if (!this.lifetime.signal.aborted && this.wbTreeOpen) void this.loadWorkbenchTree(true);
        }, 180);
        return;
      }
      if (input.hasAttribute('data-project-rename-input') && this.confirmDialog?.kind === 'project-rename') { this.confirmDialog.name = input.value; return; }
      if (input.hasAttribute('data-project-setup-input') && this.confirmDialog?.kind === 'project-settings') { this.confirmDialog.setupCommand = input.value; return; }
      if (input.hasAttribute('data-project-cleanup-input') && this.confirmDialog?.kind === 'project-settings') { this.confirmDialog.cleanupCommand = input.value; return; }
      if (input.hasAttribute('data-project-path-input') && this.confirmDialog?.kind === 'project-add-path') {
        this.confirmDialog.path = input.value;
        this.scheduleProjectInspect();
        return;
      }
      if (input.hasAttribute('data-branch-name-input') && this.confirmDialog?.kind === 'create-branch') {
        this.confirmDialog.name = input.value;
        if (this.confirmDialog.error) {
          this.confirmDialog.error = undefined;
          const errEl = input.closest('[data-session-confirm]')?.querySelector<HTMLElement>('[data-branch-error]');
          if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
          this.confirmDialogKey = this.confirmDialogRenderKey();
        }
        return;
      }
      if (input.hasAttribute('data-l2w-note') && this.confirmDialog?.kind === 'local-to-worktree') {
        this.confirmDialog.note = input.value;
        if (this.confirmDialog.error) {
          this.confirmDialog.error = undefined;
          const errEl = input.closest('[data-session-confirm]')?.querySelector<HTMLElement>('[data-l2w-error]');
          if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
          this.confirmDialogKey = this.confirmDialogRenderKey();
        }
        return;
      }
      if (input.closest('[data-proc-settings-form]') && this.confirmDialog?.kind === 'process-governance') {
        const form = input.closest<HTMLFormElement>('[data-proc-settings-form]');
        if (form) this.syncProcessDialogDraft(form);
        return;
      }
      if (input.hasAttribute('data-skills-search')) { this.skillsCtrl?.setQuery(input.value); return; }
      if (input.hasAttribute('data-goal-edit-objective') && this.current) {
        const scope = this.current.workItem.id;
        const cur = this.goalEditing.get(scope) ?? { objective: '', tokenBudget: '' };
        this.goalEditing.set(scope, { ...cur, objective: input.value });
        return;
      }
      if (input.hasAttribute('data-goal-edit-budget') && this.current) {
        const scope = this.current.workItem.id;
        const cur = this.goalEditing.get(scope) ?? { objective: this.current.session.goal?.objective ?? '', tokenBudget: '' };
        this.goalEditing.set(scope, { ...cur, tokenBudget: input.value });
        return;
      }
      if (input.hasAttribute('data-goal-raise-input') && this.current) {
        this.goalBudgetDrafts.set(this.current.workItem.id, input.value);
        return;
      }
      if (input.name === 'goal') {
        this.newGoal = input.value;
        this.syncNewGoalControl();
        if (!(event as InputEvent).isComposing) this.slashCtrl.syncFromMirrorTextarea(input as unknown as HTMLTextAreaElement, 'new');
      }
      if (input.name === 'agent') this.newAgent = input.value;
      if (input.name === 'permissionMode') this.newPermissionMode = input.value as typeof this.newPermissionMode;
      if (input.hasAttribute('data-new-model-input')) this.newCustomModelDraft = input.value;
      if (input.hasAttribute('data-session-model-input')) this.headerCustomModel.draft = input.value;
      if (input.hasAttribute('data-handoff-custom-input') && this.handoffPalette) {
        this.handoffPalette.customDraft = input.value;
        if (this.handoffPalette.customError) {
          this.handoffPalette.customError = '';
          const errEl = input.closest('[data-handoff-palette]')?.querySelector<HTMLElement>('[data-handoff-custom-error]');
          if (errEl) errEl.remove();
        }
      }
      if (input.name === 'input' && this.selected) {
        this.setSessionDraft(this.selected, input.value);
        if (this.current) this.syncSessionComposerAddAndGoal(this.current);
        if (!(event as InputEvent).isComposing) this.slashCtrl.syncFromMirrorTextarea(input as unknown as HTMLTextAreaElement, 'session');
      }
      if (input.closest('[data-session-palette]')) this.paletteResults(input.value);
    }, { signal });
    // 排在上面的监听之后：仅针对镜像 textarea 等非富文本编辑器输入更新圆形主按钮（[data-composer-editor] 已在上面单趟同步）
    this.root.addEventListener('input', event => {
      const el = event.target as Element;
      if (!el.closest?.('[data-composer-editor]') && el.closest?.('[data-session-compose]')) this.syncPrimaryButton();
    }, { signal });
    this.root.addEventListener('compositionstart', event => {
      const el = event.target as HTMLElement | null;
      if (el?.closest?.('[data-composer-editor]')) this.composerComposing = true;
    }, { signal });
    this.root.addEventListener('compositionend', event => {
      this.composerComposing = false;
      const el = event.target as HTMLElement | null;
      const editor = el?.closest?.<HTMLElement>('[data-composer-editor]');
      if (editor) {
        const scope = editor.dataset.composerEditor === 'new' ? 'new' : 'session';
        enforceComposerMaxLength(editor, this.slashCtrl.skillsForScope(scope));
        this.slashCtrl.updateFromEditor(editor, scope, { allowTokenSpacing: true });
        const val = readComposerValue(editor);
        const sel = getComposerSelection(editor);
        recordComposerUndo(editor, val, sel.start, sel.end, false);
        return;
      }
      if (el?.matches?.('textarea[name="goal"]')) this.slashCtrl.syncFromMirrorTextarea(el as HTMLTextAreaElement, 'new');
      else if (el?.matches?.('textarea[name="input"]')) this.slashCtrl.syncFromMirrorTextarea(el as HTMLTextAreaElement, 'session');
    }, { signal });
    this.root.addEventListener('focusout', event => {
      const editor = (event.target as Element | null)?.closest?.<HTMLElement>('[data-composer-editor]');
      if (!editor) return;
      const next = event.relatedTarget as Element | null;
      if (next?.closest?.('[data-slash-popover]') || next?.closest?.('[data-composer-editor]') === editor) return;
      if (!this.slashCtrl.isOpen) {
        this.slashCtrl.syncComposerTokens(editor.dataset.composerEditor === 'new' ? 'new' : 'session', { forceAll: true });
      }
    }, { signal });
    this.root.addEventListener('keyup', event => {
      const el = event.target as HTMLElement | null;
      const editor = el?.closest?.<HTMLElement>('[data-composer-editor]');
      if (editor) {
        if (event.isComposing) return;
        if (this.slashCtrl.isOpen && ['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(event.key)) return;
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          this.slashCtrl.updateFromEditor(editor, editor.dataset.composerEditor === 'new' ? 'new' : 'session');
        }
        return;
      }
      if (!el?.matches?.('textarea[name="goal"], textarea[name="input"]')) return;
      if (event.isComposing) return;
      if (this.slashCtrl.isOpen && ['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(event.key)) return;
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        this.slashCtrl.syncFromMirrorTextarea(el as HTMLTextAreaElement, el.getAttribute('name') === 'goal' ? 'new' : 'session');
      }
    }, { signal });
    // 会话日志的滚动意图：滚轮向上与 ↑ / PageUp / Home 立即停止跟随最新输出（不等滚动事件，
    // 否则下一帧到达的输出会先把视图拽回底部）；在日志里点击 / 回车按下的按钮引起的重绘保持被操作的内容不动
    const inSessionLog = (target: EventTarget | null): SessionLogScroll | undefined => {
      const keeper = this.sessionScroll;
      // 不用 instanceof Node：测试环境（JSDOM）没有全局 Node 构造器
      const node = target as Node | null;
      return keeper && typeof node?.nodeType === 'number' && keeper.log.contains(node) ? keeper : undefined;
    };
    this.root.addEventListener('wheel', event => {
      if (event.deltaY >= 0 || event.ctrlKey) return;
      inSessionLog(event.target)?.noteUpIntent();
    }, { signal, passive: true, capture: true });
    this.root.addEventListener('keydown', event => {
      const keeper = inSessionLog(event.target);
      if (!keeper || event.isComposing) return;
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) keeper.noteUpIntent();
      else if (event.key === 'Enter' || event.key === ' ') keeper.noteUserAction();
    }, { signal, capture: true });
    this.root.addEventListener('click', event => {
      inSessionLog(event.target)?.noteUserAction();
    }, { signal, capture: true });
    // 用户展开 / 收起过程与工具：不自动滚动，按展开后的位置决定是否继续跟随（等其他 toggle 处理挂载完内容再量）
    this.root.addEventListener('toggle', event => {
      const keeper = inSessionLog(event.target);
      if (keeper) queueMicrotask(() => { if (this.sessionScroll === keeper) keeper.onUserLayoutChange(); });
    }, { signal, capture: true });
    // 图片加载完会撑高内容：跟随时贴底，往上翻时保持正在读的内容不动
    this.root.addEventListener('load', event => {
      if ((event.target as Element | null)?.tagName === 'IMG') inSessionLog(event.target)?.afterChange();
    }, { signal, capture: true });
    document.fonts?.addEventListener?.('loadingdone', () => this.sessionScroll?.afterChange(), { signal });
    this.root.addEventListener('scroll', event => {
      const el = event.target as HTMLElement;
      if (this.contextMenu && (el.matches?.('.cockpit-nav-active') || el.matches?.('.cockpit-archive-body'))) {
        this.closeContextMenu();
      }
      if (this.projectMenu && !el.closest?.('[data-project-menu]')) {
        this.closeProjectMenu();
      }
      const isLog = Boolean(el.matches?.('[data-session-log]'));
      if (isLog) {
        this.pendingScrollLog = el;
        if (this.sessionScroll?.log === el) this.sessionScroll.onScroll();
        if (el.scrollTop <= 12 && this.current) this.loadOlderRounds(this.current);
      }
      const scrollInsidePopover = Boolean(el?.closest?.(
        '[data-collab-popover], [data-composer-add-popover], [data-permission-popover], [data-service-tier-popover], [data-agent-popover], [data-project-popover], [data-me-popover], [data-slash-popover], [data-handoff-palette], [data-session-overview-popover], [data-session-more-menu]',
      ));
      const needsPopoverSync = !scrollInsidePopover && this.hasOpenPositionedPopover();
      if (needsPopoverSync) this.pendingScrollPopoverSync = true;
      if (!isLog && !needsPopoverSync) return;
      const flushScroll = () => {
        this.scrollRaf = undefined;
        if (this.lifetime.signal.aborted) return;
        const scrollLog = this.pendingScrollLog;
        this.pendingScrollLog = undefined;
        const syncPopovers = this.pendingScrollPopoverSync;
        this.pendingScrollPopoverSync = false;
        if (scrollLog && scrollLog.isConnected) this.syncScrollBottomButton(scrollLog);
        if (syncPopovers) this.repositionOpenPopovers({ scrollSelected: false });
      };
      if (typeof requestAnimationFrame === 'function') {
        if (this.scrollRaf === undefined) this.scrollRaf = requestAnimationFrame(flushScroll);
      } else {
        flushScroll();
      }
    }, { signal, passive: true, capture: true });
    this.ensurePopoverResizeObserver();
    window.addEventListener('resize', () => {
      if (this.contextMenu) this.closeContextMenu();
      if (this.projectMenu) this.closeProjectMenu();
      const flushResize = () => {
        this.resizeRaf = undefined;
        this.repositionOpenPopovers({ scrollSelected: false });
      };
      if (typeof requestAnimationFrame === 'function') {
        if (this.resizeRaf === undefined) this.resizeRaf = requestAnimationFrame(flushResize);
      } else {
        flushResize();
      }
    }, { signal });
    this.root.addEventListener('mousemove', event => {
      if (!this.handoffPalette) return;
      if (!(event.target as Element | null)?.closest?.('[data-handoff-palette]')) {
        this.clearHandoffHoverTimer();
        return;
      }
      this.handleHandoffPalettePointerMove(event);
    }, { signal });
    this.root.addEventListener('mouseleave', () => {
      this.clearHandoffHoverTimer();
    }, { signal });
    // 悬停预取 summaryOnly 会话详情至 LRU，点击切会话实现零等待直出
    this.root.addEventListener('pointerover', event => {
      const btn = (event.target as Element | null)?.closest?.<HTMLElement>('[data-cockpit-nav] [data-session]');
      const sid = btn?.dataset.session;
      if (!sid || sid === this.selected || sid === this.hoverPrefetchTarget) return;
      clearTimeout(this.hoverPrefetchTimer);
      this.hoverPrefetchTarget = sid;
      if (!this.online || typeof this.client.cockpitSession !== 'function' || this.sessionLru.get(sid) || this.prefetchInFlight.has(sid)) return;
      const candidate = this.data?.items.find(item => item.workItem.id === sid);
      if (!candidate?.session.summaryOnly) return;
      this.hoverPrefetchTimer = setTimeout(() => {
        this.hoverPrefetchTimer = undefined;
        if (this.lifetime.signal.aborted || this.hoverPrefetchTarget !== sid || sid === this.selected) return;
        if (this.sessionLru.get(sid) || this.prefetchInFlight.has(sid)) return;
        this.prefetchInFlight.add(sid);
        void this.client.cockpitSession(candidate.stage.id, this.lifetime.signal, {
          history: 'summary',
          limit: SESSION_ROUNDS_PER_PAGE,
        }).then(detail => {
          if (!this.lifetime.signal.aborted && !detail.session.summaryOnly) {
            this.sessionLru.set(detail);
          }
        }).catch(() => undefined).finally(() => {
          this.prefetchInFlight.delete(sid);
        });
      }, 90);
    }, { signal, passive: true });
    this.root.addEventListener('pointerout', event => {
      const btn = (event.target as Element | null)?.closest?.<HTMLElement>('[data-cockpit-nav] [data-session]');
      if (!btn || btn.dataset.session !== this.hoverPrefetchTarget) return;
      const related = event.relatedTarget as Node | null;
      if (related && btn.contains(related)) return;
      clearTimeout(this.hoverPrefetchTimer);
      this.hoverPrefetchTimer = undefined;
      this.hoverPrefetchTarget = undefined;
    }, { signal, passive: true });
    window.addEventListener('beforeunload', event => {
      if (dirtyFileTabs(this.workbench).length > 0) {
        event.preventDefault();
        event.returnValue = '';
      }
    }, { signal });
    // 附件：粘贴截图 / 文件、拖进输入框、选择文件。粘贴纯文字时走纯文本插入并自动高亮匹配的 Skill。
    this.root.addEventListener('paste', event => {
      const field = (event.target as Element).closest?.<HTMLElement>('[data-composer-editor], textarea');
      const scope = field && this.composerScope(field);
      const files = transferFiles(event.clipboardData);
      const disabled = !field || (field.hasAttribute('data-composer-editor') ? isComposerDisabled(field) : (field as HTMLTextAreaElement).disabled);
      if (scope && files.length && !disabled) {
        event.preventDefault();
        if (this.canAttachInComposer(field.closest('.cockpit-composer'))) {
          this.addAttachments(scope, files, 'paste');
        }
        return;
      }
      if (field?.hasAttribute('data-composer-editor') && !disabled) {
        const editorScope = field.dataset.composerEditor === 'new' ? 'new' : 'session';
        handleComposerPasteText(field, event, {
          getSkills: () => this.slashCtrl.skillsForScope(editorScope),
          onChange: (_value, opts) => {
            this.slashCtrl.updateFromEditor(field, editorScope, opts);
          },
        });
      }
    }, { signal });
    this.root.addEventListener('copy', event => {
      const editor = (event.target as Element).closest?.<HTMLElement>('[data-composer-editor]');
      if (!editor) return;
      const scope = editor.dataset.composerEditor === 'new' ? 'new' : 'session';
      handleComposerCopyOrCut(editor, event, false, {
        getSkills: () => this.slashCtrl.skillsForScope(scope),
        onChange: (_value, opts) => { this.slashCtrl.updateFromEditor(editor, scope, opts); },
      });
    }, { signal });
    this.root.addEventListener('cut', event => {
      const editor = (event.target as Element).closest?.<HTMLElement>('[data-composer-editor]');
      if (!editor) return;
      const scope = editor.dataset.composerEditor === 'new' ? 'new' : 'session';
      handleComposerCopyOrCut(editor, event, true, {
        getSkills: () => this.slashCtrl.skillsForScope(scope),
        onChange: (_value, opts) => { this.slashCtrl.updateFromEditor(editor, scope, opts); },
      });
    }, { signal });
    this.root.addEventListener('dragover', event => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      // 输入框外也要拦下，不然文件会被 WebView 当成页面打开
      event.preventDefault();
      const composer = (event.target as Element).closest?.('.cockpit-composer');
      const enabled = this.canAttachInComposer(composer);
      event.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
      for (const other of this.root.querySelectorAll('.cockpit-composer.is-dragover')) if (other !== composer) other.classList.remove('is-dragover');
      composer?.classList.toggle('is-dragover', !!enabled);
    }, { signal });
    this.root.addEventListener('dragleave', event => {
      const composer = (event.target as Element).closest?.('.cockpit-composer');
      if (composer && !composer.contains(event.relatedTarget as Node | null)) composer.classList.remove('is-dragover');
    }, { signal });
    this.root.addEventListener('drop', event => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      const composer = (event.target as Element).closest?.('.cockpit-composer');
      composer?.classList.remove('is-dragover');
      const scope = composer && this.composerScope(composer);
      if (!scope || !this.canAttachInComposer(composer)) return;
      this.addAttachments(scope, transferFiles(event.dataTransfer), 'drop');
    }, { signal });
    this.root.addEventListener('change', event => {
      const picker = event.target as HTMLInputElement;
      if (!picker.hasAttribute?.('data-attach-input')) return;
      const scope = this.composerScope(picker);
      if (scope && picker.files?.length && !picker.disabled && this.canAttachInComposer(picker.closest('.cockpit-composer'))) {
        this.addAttachments(scope, [...picker.files], 'pick');
      }
      picker.value = '';
    }, { signal });
    this.root.addEventListener('change', event => {
      const checkbox = event.target as HTMLInputElement;
      if (checkbox.dataset.cvEdit) { void this.editCollabSettings(checkbox); return; }
      if (checkbox.dataset.cvReplace && this.collabIntervention?.id === checkbox.dataset.cvReplace) {
        this.collabIntervention.selected = checkbox.value;
        this.renderWorkbench();
        this.root.querySelector<HTMLElement>('[data-cv-replace]')?.focus(); return;
      }
      if (checkbox.closest('[data-proc-settings-form]') && this.confirmDialog?.kind === 'process-governance') {
        const form = checkbox.closest<HTMLFormElement>('[data-proc-settings-form]');
        if (form) this.syncProcessDialogDraft(form);
        return;
      }
      if (checkbox.hasAttribute?.('data-project-remove-choice') && this.confirmDialog?.kind === 'project-remove' && checkbox.checked) {
        this.confirmDialog.choice = checkbox.value === 'keep' ? 'keep' : 'unload';
        return;
      }
      if (checkbox.hasAttribute?.('data-confirm-remove-worktree') && this.confirmDialog?.kind === 'delete') {
        this.confirmDialog.removeWorktree = checkbox.checked;
        return;
      }
      if (checkbox.dataset.projectCleanupSelect && this.confirmDialog?.kind === 'project-cleanup') {
        const id = checkbox.dataset.projectCleanupSelect;
        const next = new Set(this.confirmDialog.selected);
        if (checkbox.checked) next.add(id); else next.delete(id);
        this.confirmDialog = { ...this.confirmDialog, selected: [...next], forceConfirm: false, error: undefined };
        const dialog = checkbox.closest<HTMLDialogElement>('[data-session-confirm]');
        if (dialog) this.syncProjectCleanupControls(dialog);
        return;
      }
      if (checkbox.hasAttribute?.('data-project-cleanup-force-confirm') && this.confirmDialog?.kind === 'project-cleanup') {
        this.confirmDialog = { ...this.confirmDialog, forceConfirm: checkbox.checked, error: undefined };
        const dialog = checkbox.closest<HTMLDialogElement>('[data-session-confirm]');
        if (dialog) this.syncProjectCleanupControls(dialog);
        return;
      }
      if (checkbox.hasAttribute?.('data-l2w-include-dirty') && this.confirmDialog?.kind === 'local-to-worktree') {
        const hadError = Boolean(this.confirmDialog.error);
        this.confirmDialog = { ...this.confirmDialog, includeLocalDirty: checkbox.checked, error: undefined };
        if (hadError) {
          const errEl = checkbox.closest('[data-session-confirm]')?.querySelector<HTMLElement>('[data-l2w-error]');
          if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
          this.confirmDialogKey = this.confirmDialogRenderKey();
        }
        return;
      }
      if ((event.target as HTMLSelectElement).hasAttribute?.('data-l2w-agent') && this.confirmDialog?.kind === 'local-to-worktree') {
        const dlg = this.confirmDialog;
        const nextAgentId = (event.target as HTMLSelectElement).value;
        const { item } = dlg;
        const currentAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
        const carryModel = nextAgentId === currentAgentId && item.session.model?.requested && item.session.model.requested !== 'default'
          ? item.session.model.requested
          : 'default';
        const carryEffort = nextAgentId === currentAgentId && item.session.effort?.requested && item.session.effort.requested !== 'default'
          ? item.session.effort.requested
          : 'default';
        const hadError = Boolean(dlg.error);
        this.confirmDialog = { ...dlg, agentId: nextAgentId, model: carryModel, effort: carryEffort, error: undefined };
        const dialog = (event.target as Element).closest<HTMLElement>('[data-session-confirm]');
        const modelRow = dialog?.querySelector<HTMLElement>('[data-l2w-model-row]');
        if (modelRow) {
          const disabled = this.busy || !this.online ? ' disabled' : '';
          const parts = this.renderLocalToWorktreeModelRowParts(item, nextAgentId, carryModel, carryEffort, disabled);
          modelRow.classList.toggle('has-effort', parts.hasEffort);
          modelRow.innerHTML = parts.html;
        }
        if (hadError) {
          const errEl = dialog?.querySelector<HTMLElement>('[data-l2w-error]');
          if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
          this.confirmDialogKey = this.confirmDialogRenderKey();
        }
        return;
      }
      if ((event.target as HTMLSelectElement).hasAttribute?.('data-l2w-model') && this.confirmDialog?.kind === 'local-to-worktree') {
        const dlg = this.confirmDialog;
        const nextModel = (event.target as HTMLSelectElement).value || 'default';
        const agent = this.agentsForItem(dlg.item).find(candidate => candidate.id === dlg.agentId);
        const options = effectiveAgentModels(agent, nextModel !== 'default' ? nextModel : undefined);
        const meta = resolveModelEffortMeta(options, nextModel, dlg.effort);
        const adapted = adaptEffortForModel(dlg.effort, meta.supported, meta.defaultEffort);
        const hadError = Boolean(dlg.error);
        this.confirmDialog = { ...dlg, model: nextModel, effort: adapted.requested, error: undefined };
        const dialog = (event.target as Element).closest<HTMLElement>('[data-session-confirm]');
        const modelRow = dialog?.querySelector<HTMLElement>('[data-l2w-model-row]');
        if (modelRow) {
          const disabled = this.busy || !this.online ? ' disabled' : '';
          const parts = this.renderLocalToWorktreeModelRowParts(dlg.item, dlg.agentId, nextModel, adapted.requested, disabled);
          modelRow.classList.toggle('has-effort', parts.hasEffort);
          modelRow.innerHTML = parts.html;
        }
        if (hadError) {
          const errEl = dialog?.querySelector<HTMLElement>('[data-l2w-error]');
          if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
          this.confirmDialogKey = this.confirmDialogRenderKey();
        }
        return;
      }
      if ((event.target as HTMLSelectElement).hasAttribute?.('data-l2w-effort') && this.confirmDialog?.kind === 'local-to-worktree') {
        const hadError = Boolean(this.confirmDialog.error);
        const nextEffort = (event.target as HTMLSelectElement).value || 'default';
        this.confirmDialog = { ...this.confirmDialog, effort: nextEffort, error: undefined };
        if (hadError) {
          const errEl = (event.target as Element).closest('[data-session-confirm]')?.querySelector<HTMLElement>('[data-l2w-error]');
          if (errEl) { errEl.textContent = ''; errEl.hidden = true; }
          this.confirmDialogKey = this.confirmDialogRenderKey();
        }
        return;
      }
      const input = event.target as HTMLSelectElement;
      if (input.dataset.collabReviewerAgent) {
        const scope = input.dataset.collabReviewerAgent === 'new' ? 'new' : 'session';
        const slotIndex = Math.max(0, Number(input.dataset.reviewerSlot) || 0);
        const nextAgentId = input.value;
        this.updateCollabReviewerSlot(scope, slotIndex, prev => ({
          agentId: nextAgentId,
          ...(prev.focus ? { focus: prev.focus } : {}),
        }));
        return;
      }
      if (input.dataset.collabReviewerModel) {
        const scope = input.dataset.collabReviewerModel === 'new' ? 'new' : 'session';
        const slotIndex = Math.max(0, Number(input.dataset.reviewerSlot) || 0);
        const nextModel = input.value;
        this.updateCollabReviewerSlot(scope, slotIndex, (prev, agents) => {
          const agentObj = agents.find(a => a.id === prev.agentId);
          const supported = reviewerEffortOptions(agentObj, nextModel);
          const keepEffort = prev.effort && supported.includes(prev.effort) ? prev.effort : undefined;
          return {
            agentId: prev.agentId,
            ...(nextModel && nextModel !== 'default' ? { model: nextModel } : {}),
            ...(keepEffort ? { effort: keepEffort } : {}),
            ...(prev.focus ? { focus: prev.focus } : {}),
          };
        });
        return;
      }
      if (checkbox.dataset.collabToggleEnabled) {
        const scope = checkbox.dataset.collabToggleEnabled === 'new' ? 'new' : 'session';
        if (scope === 'new') {
          this.newCollabEnabled = checkbox.checked;
          this.syncNewCollabControl();
        } else if (this.current) {
          this.mutateSessionCollabPolicy(this.current, { enabled: checkbox.checked });
        }
        return;
      }
      if (checkbox.dataset.collabAgentOpt) {
        const scope = checkbox.dataset.collabAgentOpt === 'new' ? 'new' : 'session';
        const container = checkbox.closest('[data-collab-popover]');
        const allBoxes = container ? [...container.querySelectorAll<HTMLInputElement>(`[data-collab-agent-opt="${scope}"]`)] : [];
        const checkedIds = allBoxes.filter(el => el.checked).map(el => el.value);
        if (checkedIds.length === 0) {
          checkbox.checked = true;
          return;
        }
        const allSelected = checkedIds.length === allBoxes.length;
        if (scope === 'new') {
          this.newCollabAllowedAgentIds = allSelected ? undefined : checkedIds;
          this.syncNewCollabControl();
        } else if (this.current) {
          this.mutateSessionCollabPolicy(this.current, { allowedAgentIds: allSelected ? null : checkedIds });
        }
        return;
      }
      if ((event.target as HTMLInputElement).dataset?.collabLimitInput) {
        const el = event.target as HTMLInputElement;
        const scope = el.dataset.collabLimitInput === 'new' ? 'new' : 'session';
        const parsed = Math.max(1, Math.min(50, Math.round(Number(el.value) || 6)));
        if (scope === 'new') {
          this.newCollabMaxPerChain = parsed;
          this.syncNewCollabControl();
        } else if (this.current) {
          this.mutateSessionCollabPolicy(this.current, { maxDelegationsPerChain: parsed });
        }
        return;
      }
      if (input.dataset.sessionAccountSelect) {
        void this.switchSessionAccount(input.dataset.sessionAccountSelect, input.value, Boolean(this.root.querySelector<HTMLInputElement>('[data-session-account-pin]')?.checked));
        return;
      }
      if (checkbox.dataset.sessionAccountPin) {
        const id = this.root.querySelector<HTMLSelectElement>('[data-session-account-select]')?.value;
        if (id) void this.switchSessionAccount(checkbox.dataset.sessionAccountPin, id, checkbox.checked);
        return;
      }
      if (input.dataset.projectPolicyMode && this.confirmDialog?.kind === 'project-settings') {
        const eng = input.dataset.projectPolicyMode as CockpitEngineId;
        const mode = input.value === 'pin' ? 'pin' : input.value === 'allowlist' ? 'allowlist' : 'inherit';
        const p = this.confirmDialog.accountPolicies[eng];
        const first = p.allowedAccountIds[0] ?? this.data?.engines?.find(e => e.engine === eng)?.accountsPreview?.find(a => a.enabled && a.status === 'ready')?.id;
        p.mode = mode;
        if (mode === 'pin') p.allowedAccountIds = first ? [first] : [];
        if (!this.confirmDialog.dirtyEngines.includes(eng)) this.confirmDialog.dirtyEngines.push(eng);
        this.confirmDialogKey = '';
        this.renderConfirmDialog();
        return;
      }
      if (checkbox.dataset.projectAllowAccount && checkbox.dataset.engine && this.confirmDialog?.kind === 'project-settings') {
        const eng = checkbox.dataset.engine as CockpitEngineId;
        const p = this.confirmDialog.accountPolicies[eng];
        const id = checkbox.dataset.projectAllowAccount;
        p.allowedAccountIds = [...p.allowedAccountIds.filter(value => value !== id), ...(checkbox.checked ? [id] : [])];
        if (!this.confirmDialog.dirtyEngines.includes(eng)) this.confirmDialog.dirtyEngines.push(eng);
        return;
      }
      if (input.dataset.projectPolicyAccount && this.confirmDialog?.kind === 'project-settings') {
        const eng = input.dataset.projectPolicyAccount as CockpitEngineId;
        this.confirmDialog.accountPolicies[eng].allowedAccountIds = Array.from(input.selectedOptions, o => o.value).filter(Boolean);
        if (!this.confirmDialog.dirtyEngines.includes(eng)) this.confirmDialog.dirtyEngines.push(eng);
        return;
      }
      if (checkbox.dataset.projectPolicyBlockRelays && this.confirmDialog?.kind === 'project-settings') {
        const eng = checkbox.dataset.projectPolicyBlockRelays as CockpitEngineId;
        this.confirmDialog.accountPolicies[eng].blockRelays = checkbox.checked;
        if (!this.confirmDialog.dirtyEngines.includes(eng)) this.confirmDialog.dirtyEngines.push(eng);
        return;
      }
      if (input.hasAttribute('data-cockpit-theme')) { this.applyTheme(input.value as 'system' | 'light' | 'dark'); this.renderRailState(); }
      if (input.hasAttribute('data-skills-project')) {
        this.skillsCtrl?.setProject(input.value);
        return;
      }
      if (input.hasAttribute('data-skills-filter')) {
        this.skillsCtrl?.setFilter(input.value as SkillsStatusFilter);
        return;
      }
      if (input.hasAttribute('data-new-base-ref')) {
        this.newWorkspaceBaseRef = input.value;
        return;
      }
      if (input.name === 'agent' && input.closest('[data-session-new]')) {
        this.selectNewAgent(input.value);
      }
      if (input.hasAttribute('data-intervention-category') && this.current) {
        const item = this.current; const id = Number(input.getAttribute('data-intervention-category')); const subtype = input.getAttribute('data-intervention-subtype') ?? 'manual_reclassification';
        void this.action(async () => { await this.client.correctCockpitIntervention(id, { category: input.value as InterventionCategory, subtype, reason: '在驾驶舱手动更正分类' }); });
      }
    }, { signal });
    this.root.addEventListener('keydown', event => {
      const target = event.target as Element | null;
      const composerEditor = target?.closest?.<HTMLElement>('[data-composer-editor]') ?? null;
      if (this.slashCtrl.isOpen && !event.isComposing && (composerEditor || target?.matches?.('textarea[name="goal"], textarea[name="input"]'))) {
        if (this.slashCtrl.handleKeydown(event)) return;
      }
      if (composerEditor && !event.isComposing) {
        const scope = composerEditor.dataset.composerEditor === 'new' ? 'new' : 'session';
        if (handleComposerKeydown(composerEditor, event, {
          getSkills: () => this.slashCtrl.skillsForScope(scope),
          onChange: (_value, opts) => {
            this.slashCtrl.updateFromEditor(composerEditor, scope, opts);
          },
        })) return;
      }
      if (target?.closest('.composer-add-anchor')) {
        const scope = target.closest<HTMLElement>('.composer-add-anchor')!.querySelector<HTMLElement>('[data-composer-add-toggle]')?.dataset.composerAddToggle as ComposerAddScope | undefined;
        if (scope) {
          this.handleListboxPopoverKeydown(event, target, {
            toggleSelector: '[data-composer-add-toggle]',
            popoverSelector: '[data-composer-add-popover]',
            itemSelector: `[data-composer-add-popover="${scope}"] [role^="menuitem"]:not(:disabled)`,
            close: () => this.closeComposerAddPopover(true),
          });
        }
      } else if (target?.closest('.cockpit-agent-anchor')) {
        this.handleListboxPopoverKeydown(event, target, {
          toggleSelector: '[data-agent-toggle]',
          popoverSelector: '[data-agent-popover]',
          itemSelector: '[data-agent-popover] [data-agent-pick]',
          close: () => this.closeAgentPopover(true),
        });
      } else if (target?.closest('.cockpit-permission-anchor')) {
        const scope = target.closest<HTMLElement>('.cockpit-permission-anchor')!.querySelector<HTMLElement>('[data-permission-toggle]')!.dataset.permissionToggle as 'new' | 'session';
        this.handleListboxPopoverKeydown(event, target, {
          toggleSelector: '[data-permission-toggle]',
          popoverSelector: '[data-permission-popover]',
          itemSelector: `[data-permission-popover="${scope}"] [data-permission-pick]`,
          close: () => this.closePermissionPopover(true),
        });
      } else if (target?.closest('.cockpit-speed-anchor')) {
        const toggle = target.closest<HTMLElement>('.cockpit-speed-anchor')!.querySelector<HTMLElement>('[data-service-tier-toggle]');
        if (toggle?.dataset.serviceTierMode === 'menu') {
          const scope = toggle.dataset.serviceTierToggle as 'new' | 'session';
          this.handleListboxPopoverKeydown(event, target, {
            toggleSelector: '[data-service-tier-toggle]',
            popoverSelector: '[data-service-tier-popover]',
            itemSelector: `[data-service-tier-popover="${scope}"] [data-service-tier-pick]`,
            close: () => this.closeServiceTierPopover(true),
          });
        }
      } else if (target?.matches('[data-new-model-input]')) {
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); this.confirmNewCustomModel(); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.cancelNewCustomModel(); }
      } else if (target?.matches('[data-session-model-input]')) {
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); this.confirmSessionCustomModel(); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.cancelSessionCustomModel(); }
      } else if (target?.matches('[data-handoff-custom-input]')) {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); this.confirmHandoffCustomModel(); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.cancelHandoffCustomModel(); }
      } else if (target?.matches('[data-effort-track]')) {
        const scope = target.getAttribute('data-effort-track') as 'new' | 'session' | 'handoff';
        const levels = (target.getAttribute('data-effort-levels') ?? '').split(',').filter(Boolean);
        const currentIdx = Math.max(0, Number(target.getAttribute('aria-valuenow') ?? 0));
        if (levels.length > 1) {
          let nextIdx: number | undefined;
          if (event.key === 'ArrowRight' || event.key === 'ArrowUp') nextIdx = Math.min(levels.length - 1, currentIdx + 1);
          else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') nextIdx = Math.max(0, currentIdx - 1);
          else if (event.key === 'Home') nextIdx = 0;
          else if (event.key === 'End') nextIdx = levels.length - 1;
          if (nextIdx !== undefined && nextIdx !== currentIdx) {
            event.preventDefault();
            this.selectEffort(scope, levels[nextIdx]);
          }
        }
      } else if (target?.closest('[data-session-context-menu]')) {
        const menu = target.closest<HTMLElement>('[data-session-context-menu]')!;
        const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
        const idx = items.indexOf(target as HTMLButtonElement);
        if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End')) {
          event.preventDefault();
          const next = event.key === 'Home' ? 0
            : event.key === 'End' ? items.length - 1
            : event.key === 'ArrowDown' ? (idx + 1 + items.length) % items.length
            : (idx - 1 + items.length) % items.length;
          items[next]?.focus();
        }
      } else if (target?.closest('[data-handoff-palette]')) {
        const paletteEl = target.closest<HTMLElement>('[data-handoff-palette]')!;
        if (target.matches('[data-handoff-agent]') && ['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowRight'].includes(event.key)) {
          event.preventDefault();
          if (event.key === 'ArrowRight') {
            (paletteEl.querySelector<HTMLButtonElement>('[data-handoff-model].is-selected') ?? paletteEl.querySelector<HTMLButtonElement>('[data-handoff-model]'))?.focus();
          } else {
            const rows = [...paletteEl.querySelectorAll<HTMLButtonElement>('[data-handoff-agent]')];
            const idx = rows.indexOf(target as HTMLButtonElement);
            if (rows.length) {
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
                : (idx + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
              const nextId = rows[next]?.dataset.handoffAgent;
              if (nextId) {
                this.setHandoffPaletteAgent(nextId);
                [...this.root.querySelectorAll<HTMLButtonElement>('[data-handoff-agent]')].find(el => el.dataset.handoffAgent === nextId)?.focus();
              }
            }
          }
        } else if (target.matches('[data-handoff-model]') && ['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft'].includes(event.key)) {
          event.preventDefault();
          if (event.key === 'ArrowLeft') {
            paletteEl.querySelector<HTMLButtonElement>('[data-handoff-agent].is-active')?.focus();
          } else {
            const items = [...paletteEl.querySelectorAll<HTMLButtonElement>('[data-handoff-model]')];
            const idx = items.indexOf(target as HTMLButtonElement);
            if (items.length) {
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
                : (idx + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
              items[next]?.focus();
            }
          }
        }
      } else if (target?.closest('[data-model-popover]')) {
        const popover = target.closest<HTMLElement>('[data-model-popover]')!;
        const items = [...popover.querySelectorAll<HTMLButtonElement>('button[data-model-pick]')];
        const idx = items.indexOf(target as HTMLButtonElement);
        if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End')) {
          event.preventDefault();
          const next = event.key === 'Home' ? 0
            : event.key === 'End' ? items.length - 1
            : event.key === 'ArrowDown' ? (idx + 1 + items.length) % items.length
            : (idx - 1 + items.length) % items.length;
          items[next]?.focus();
        }
      }
    }, { signal });
    this.root.addEventListener('pointerdown', event => {
      const target = event.target as Element | null;
      if (target?.closest('[data-slash-popover]')) {
        event.preventDefault();
        return;
      }
      const track = target?.closest<HTMLElement>('[data-effort-track]');
      if (!track) return;
      this.startEffortDrag(track, event);
    }, { signal });
    this.root.addEventListener('submit', event => {
      event.preventDefault();
      this.slashCtrl.close();
      const form = event.target as HTMLFormElement;
      if (form.hasAttribute('data-create-branch-form')) {
        void this.submitCreateBranch();
        return;
      }
      if (form.hasAttribute('data-project-add-form')) {
        void this.submitProjectAddPath();
        return;
      }
      if (form.hasAttribute('data-project-rename-form')) { void this.submitProjectRename(); return; }
      if (form.hasAttribute('data-project-settings-form')) { void this.submitProjectSettings(); return; }
      if (form.hasAttribute('data-proc-settings-form') && this.confirmDialog?.kind === 'process-governance') {
        void this.submitProcessSettingsDialog(form);
        return;
      }
      if (form.hasAttribute('data-goal-edit-form')) {
        void this.submitGoalEditForm(form);
        return;
      }
      if (form.hasAttribute('data-goal-raise-form')) {
        void this.submitGoalRaiseBudgetForm(form);
        return;
      }
      if (form.hasAttribute('data-local-to-worktree-form')) {
        void this.submitLocalToWorktree();
        return;
      }
      if (form.hasAttribute('data-session-new')) {
        this.closeAgentPopover();
        this.composerAddPopover = null;
        // busy 状态会禁用表单控件；必须先取出值，禁用后 FormData 会忽略这些字段。
        const fields = new FormData(form);
        const newEditor = form.querySelector<HTMLElement>('[data-composer-editor="new"]');
        const mirrorGoal = String(fields.get('goal') ?? '');
        const goal = (newEditor
          ? (mirrorGoal !== readComposerValue(newEditor) ? mirrorGoal : serializeComposerForSubmit(newEditor))
          : mirrorGoal).trim();
        const projectId = this.newProject()?.id; const agentId = String(fields.get('agent') ?? ''); const permissionMode = String(fields.get('permissionMode') ?? 'auto') as import('../types.js').PermissionMode;
        let selectedModel = this.newModel;
        if (this.newCustomModelOpen) {
          const draft = this.newCustomModelDraft.trim();
          if (draft && !isValidSessionModelDraft(draft)) {
            this.error = '模型名称不能包含空白或控制字符'; this.render(); return;
          }
          selectedModel = draft || this.newModel;
        } else {
          const fieldModel = String(fields.get('model') ?? '').trim();
          if (fieldModel && fieldModel !== '__custom__') selectedModel = fieldModel;
        }
        const blocked = this.attachmentBlock('new');
        if (blocked) { this.error = blocked; this.render(); return; }
        const attachments = this.attachments.ids('new');
        const attachmentNames = this.attachments.list('new').filter(item => item.status === 'ready').map(item => item.name);
        const leadingNewGoal = parseLeadingGoalCommand(goal);
        if (leadingNewGoal && leadingNewGoal.action !== 'set') {
          this.error = '新建会话时请直接填写目标描述，例如 /goal 跑通全部测试并修复失败';
          this.render();
          (newEditor ?? form.querySelector<HTMLElement>('textarea'))?.focus();
          return;
        }
        const goalModeActive = this.newGoalMode || leadingNewGoal?.action === 'set';
        const cleanGoalInput = leadingNewGoal?.action === 'set' ? leadingNewGoal.objective : goal;
        if (goalModeActive && !cleanGoalInput) {
          this.error = '开启目标模式时请填写目标描述';
          this.render();
          (newEditor ?? form.querySelector<HTMLElement>('textarea'))?.focus();
          return;
        }
        if (!cleanGoalInput && !attachments.length) {
          this.error = '请填写目标或添加附件'; this.render();
          (newEditor ?? form.querySelector<HTMLElement>('textarea'))?.focus();
          return;
        }
        const effectiveGoal = cleanGoalInput || `（附件：${attachmentNames.join('、')}）`;
        const title = (cleanGoalInput ? cleanGoalInput.split('\n')[0] : attachmentNames.join('、')).slice(0, 80);
        const goalModePayload = goalModeActive
          ? {
            enabled: true as const,
            objective: cleanGoalInput,
          }
          : undefined;
        if (projectId && agentId) void this.action(async () => {
          const catalog = effectiveGoal.includes('/')
            ? await this.slashCtrl.resolveCatalog('new', agentId, projectId)
            : this.slashCtrl.cachedCatalog('new', agentId, projectId);
          const matchedSkills = extractMatchedSkills(effectiveGoal, catalog?.skills ?? []);
          const skillRefs = matchedSkills.map(skill => ({ name: skill.name, path: skill.entryFilePath }));
          const selectedWorkspaceMode = this.newProject()?.isGitRepo === false ? 'local' : this.newWorkspaceMode;
          const selectedBaseRef = selectedWorkspaceMode === 'worktree' ? this.newWorkspaceBaseRef.trim() : '';
          const knownLegacyCore = this.isLegacyCollabCore();
          const collabInput: SessionCollaborationPolicyInput | undefined = this.supportsCollaborationV3() ? this.v3Policy('new') : this.newCollabEnabled
            ? {
                enabled: true,
                strategy: this.newCollabStrategy,
                ...(this.newCollabStrategy !== 'auto'
                  ? {
                      ...(!knownLegacyCore ? {
                        strategyScope: this.newCollabStrategyScope,
                        ...(this.newCollabStrategyScope === 'turn' && this.newCollabReturnAfterTurn
                          ? { returnAfterTurn: this.newCollabReturnAfterTurn }
                          : {}),
                      } : {}),
                      reviewers: resolveEffectiveReviewers(this.newAgents(), agentId, this.newCollabStrategy, this.newCollabReviewers),
                    }
                  : {}),
                ...(this.newCollabAllowedAgentIds?.length ? { allowedAgentIds: this.newCollabAllowedAgentIds } : {}),
                maxDelegationsPerChain: this.newCollabMaxPerChain,
              }
            : undefined;
          const basePublishPayload = {
            projectId, template: 'session' as const, title, goal: effectiveGoal, agents: { develop: agentId }, permissionMode,
            workspaceMode: selectedWorkspaceMode,
            ...(selectedBaseRef ? { workspaceBaseRef: selectedBaseRef } : {}),
            ...(selectedModel && selectedModel !== 'default' ? { model: selectedModel } : {}),
            ...(this.newEffort && this.newEffort !== 'default' ? { effort: this.newEffort } : {}),
            ...(this.newServiceTier && this.newServiceTier !== 'default' ? { serviceTier: this.newServiceTier } : {}),
            ...(attachments.length ? { attachments } : {}),
            ...(skillRefs.length ? { skills: skillRefs } : {}),
            ...(goalModePayload ? { goalMode: goalModePayload } : {}),
          };
          let created;
          try {
            created = await this.client.publish({
              ...basePublishPayload,
              ...(collabInput ? { collaboration: collabInput } : {}),
            });
          } catch (err) {
            if (!knownLegacyCore && collabInput && !collabInput.version && isLegacyCollabPatchError(err, collabInput)) {
              this.legacyCollabFallbackHit = true;
              this.renderRailState();
              this.renderCoreSyncBanner();
              created = await this.client.publish({
                ...basePublishPayload,
                collaboration: stripLegacyCollabV2Fields(collabInput),
              });
            } else {
              throw err;
            }
          }
          this.newCollabPolicies.delete(projectId);
          savePreference('newSessionProject', projectId);
          this.newGoal = ''; this.newGoalMode = false; this.composerAddPopover = null; this.newCollabEnabled = false; this.newCollabStrategy = 'auto'; this.newCollabStrategyScope = 'turn'; this.newCollabReturnAfterTurn = undefined; this.newCollabReviewers = undefined; this.newCollabAllowedAgentIds = undefined; this.newCollabMaxPerChain = 6; this.collabPopoverScope = null; this.collabFocusedReviewerSlot = null; this.newModel = 'default'; this.newEffort = 'default'; this.newServiceTier = 'default'; this.newWorkspaceBaseRef = ''; this.newCustomModelOpen = false; this.newCustomModelDraft = ''; this.modelEffortPopover = null; this.serviceTierPopover = null; this.effortFallbackNotice = '';
          if (newEditor) { setComposerValue(newEditor, '', []); resetComposerUndo(newEditor, ''); }
          this.attachments.clear('new'); await this.refresh(); this.select(created.id);
        });
      }
      if (form.hasAttribute('data-wb-dlg-compose')) {
        const childStageId = form.dataset.childStageId;
        const delegationId = form.dataset.dlgId;
        const inputEl = form.querySelector<HTMLInputElement>('[data-wb-dlg-input]');
        const body = inputEl?.value.trim() ?? '';
        if (childStageId && body && this.online && !this.busy) {
          void this.action(async () => {
            const tab = activeWorkbenchTab(this.workbench);
            const t = tab?.kind === 'delegation' && tab.delegationId === delegationId ? tab.delegation?.task : undefined;
            if (delegationId && t) {
              const { revision, runNo, attemptNo } = t;
              const previous = this.childMessageIds.get(delegationId);
              const id = previous?.text === body ? previous.id : globalThis.crypto.randomUUID();
              this.childMessageIds.set(delegationId, { text: body, id });
              await this.client.sendStageInput(childStageId, body, [], [], id, { revision, runNo, attemptNo });
              this.childMessageIds.delete(delegationId);
            } else await this.client.sendStageInput(childStageId, body);
            if (delegationId) {
              const draft = this.childDrafts.get(delegationId);
              if (!draft || draft.trim() === body) {
                this.childDrafts.delete(delegationId);
                const currentInput = this.root.querySelector<HTMLInputElement>('[data-wb-dlg-input]');
                if (currentInput?.form?.dataset.dlgId === delegationId) currentInput.value = '';
              }
              const detail = await this.client.delegationDetail(delegationId);
              this.updateDelegationTab(delegationId, tab => ({
                ...tab,
                delegation: detail.delegation, attempts: detail.attempts, controls: detail.controls, chainSummary: detail.chainSummary,
                item: { workItem: detail.workItem, stage: detail.stage, session: detail.session },
              }));
            }
          });
        }
        return;
      }
      if (form.hasAttribute('data-session-compose') && this.current) { const item = this.current; this.composerAddPopover = null; const replyEditor = form.querySelector<HTMLElement>('[data-composer-editor="session"]'); const input = form.querySelector<HTMLTextAreaElement>('textarea')!; const rawEditorVal = replyEditor ? readComposerValue(replyEditor) : input.value; const text = (replyEditor ? (input.value !== rawEditorVal ? input.value : serializeComposerForSubmit(replyEditor)) : input.value).trim();
        const scope = item.workItem.id; const blocked = this.attachmentBlock(scope);
        if (blocked) { this.error = blocked; this.render(); return; }
        const attachments = this.attachments.ids(scope);
        // 准备交接时，按圆形按钮发出的是交接：输入框内容是给目标 Agent 的交接要求（可以不写）
        const switchTarget = this.switchTargets.get(scope);
        if (switchTarget) {
          if (switchTarget.mode === 'fork') {
            const round = switchTarget.round ?? item.session.handoffReady?.round ?? item.session.rounds.at(-1)?.number ?? 0;
            const attempt = switchTarget.attempt ?? item.stage.attempts;
            if (round >= 1) this.handoff(switchTarget.agentId, attempt, round, switchTarget.modelChoice, switchTarget.effortChoice);
          } else {
            this.submitSwitch(item, switchTarget, text, attachments);
          }
          return;
        }
        const goalDraftArmed = this.sessionGoalArmed.has(scope);
        if (!text && !attachments.length) {
          if (goalDraftArmed) {
            this.error = '开启目标模式时请填写目标描述';
            this.render();
            this.focusComposerEditorEnd('session');
          }
          return;
        }
        if (!this.online || this.busy) return;
        const clearComposeInput = () => {
          this.drafts.delete(scope);
          this.sessionGoalArmed.delete(scope);
          this.bumpSessionDraftRev(scope);
          input.value = '';
          if (replyEditor) { setComposerValue(replyEditor, '', []); resetComposerUndo(replyEditor, ''); }
          this.sessionTokenSyncKey = '';
        };
        const submitGoalAndClearOnSuccess = (objective: string) => {
          const submittedRaw = input.value !== rawEditorVal ? input.value : rawEditorVal;
          if (replyEditor && input.value !== rawEditorVal) {
            setComposerValue(replyEditor, submittedRaw, this.slashCtrl.skillsForScope('session'), { forceAll: true });
            resetComposerUndo(replyEditor, submittedRaw);
          }
          if (this.drafts.get(scope) !== submittedRaw) this.drafts.set(scope, submittedRaw);
          const submittedRev = this.sessionDraftRev.get(scope) ?? 0;
          const hadStoredDraft = true;
          void this.submitSetGoal(item, objective).then(ok => {
            if (!ok || this.lifetime.signal.aborted) return;
            const currentDraft = this.drafts.get(scope) ?? '';
            const liveRefs = this.selected === scope ? this.getSessionRefs(scope) : undefined;
            const liveEditor = this.selected === scope
              ? (liveRefs ? liveRefs.replyEditor : this.root.querySelector<HTMLElement>('[data-composer-editor="session"]'))
              : null;
            const liveInput = this.selected === scope
              ? (liveRefs?.input ?? this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea[name="input"]'))
              : null;
            const sameRev = (this.sessionDraftRev.get(scope) ?? 0) === submittedRev;
            const liveMatches = this.selected === scope
              ? (() => {
                  const editorVal = liveEditor ? readComposerValue(liveEditor) : undefined;
                  const liveVal = liveEditor
                    ? (liveInput && liveInput.value !== editorVal ? liveInput.value : editorVal!)
                    : (liveInput?.value ?? currentDraft);
                  return liveVal === submittedRaw;
                })()
              : (currentDraft === submittedRaw || (!hadStoredDraft && currentDraft === ''));
            if (sameRev && liveMatches) {
              this.sessionGoalArmed.delete(scope);
              this.drafts.delete(scope);
              this.bumpSessionDraftRev(scope);
              if (this.selected === scope) {
                if (liveInput) liveInput.value = '';
                if (liveEditor) { setComposerValue(liveEditor, '', []); resetComposerUndo(liveEditor, ''); }
                this.sessionTokenSyncKey = '';
              }
            }
            if (this.selected === scope && this.current) {
              this.syncSessionComposerAddAndGoal(this.current);
              this.syncPrimaryButton();
            }
          });
        };
        // 以 `/goal` 行首开头时无条件优先走目标模式统一命令（先于普通原生命令与技能解析）
        const leadingGoalCmd = parseLeadingGoalCommand(text);
        if (goalDraftArmed && this.isSessionGoalActiveExisting(item) && (!leadingGoalCmd || leadingGoalCmd.action === 'set')) {
          this.error = '此会话已有进行中的目标，请在上方目标条编辑目标，或点底栏「目标 ×」取消后再作为普通消息发送';
          this.goalExpanded.set(scope, true);
          this.render();
          return;
        }
        if (leadingGoalCmd && attachments.length > 0) {
          this.error = '执行 /goal 指令时请先发送或移除待上传附件';
          this.render();
          return;
        }
        if (leadingGoalCmd) {
          const engine = this.sessionEngineOf(item);
          if (leadingGoalCmd.action === 'inspect') {
            clearComposeInput();
            if (item.session.goal) {
              this.goalExpanded.set(scope, true);
              this.goalNotices.delete(scope);
            } else {
              this.error = '当前会话尚未设置目标，请输入 /goal <目标描述> 开启目标模式。';
            }
            this.render();
            return;
          }
          if (leadingGoalCmd.action === 'pause' || leadingGoalCmd.action === 'resume') {
            if (engine !== 'codex') {
              const msg = leadingGoalCmd.action === 'pause'
                ? '当前引擎不支持暂停目标，请使用 /goal clear 解除目标。'
                : '当前引擎不支持恢复目标，请使用 /goal <目标描述> 重新设置。';
              if (item.session.goal) this.goalNotices.set(scope, { message: msg, error: true });
              else this.error = msg;
              clearComposeInput();
              this.render();
              return;
            }
            clearComposeInput();
            void (leadingGoalCmd.action === 'pause' ? this.submitPauseGoal(item) : this.submitResumeGoal(item));
            return;
          }
          if (leadingGoalCmd.action === 'clear') {
            clearComposeInput();
            void this.submitClearGoal(item, false);
            return;
          }
          if (leadingGoalCmd.action === 'set') {
            submitGoalAndClearOnSuccess(leadingGoalCmd.objective);
            return;
          }
        }
        if (goalDraftArmed) {
          if (attachments.length > 0) {
            this.error = '开启目标模式时请先发送或移除待上传附件';
            this.render();
            return;
          }
          submitGoalAndClearOnSuccess(text);
          return;
        }
        // 以 `/` 开头且无附件时可能是引擎原生维护命令（/compact、/clear 等），沿用阻塞动作路径解析后派发
        if (!attachments.length && text.startsWith('/') && typeof this.client.runStageCommand === 'function') {
          void this.action(async () => {
            const agentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop ?? '';
            const projectId = item.workItem.projectId;
            const catalog = agentId
              ? await this.slashCtrl.resolveCatalog('session', agentId, projectId, item.stage.id, item.stage.attempts)
              : undefined;
            const leadingCmd = parseLeadingNativeCommand(text, catalog?.commands ?? []);
            if (leadingCmd) {
              await this.client.runStageCommand(item.stage.id, item.stage.attempts, leadingCmd.command.name, leadingCmd.args);
              this.drafts.delete(item.workItem.id); this.bumpSessionDraftRev(item.workItem.id); input.value = '';
              if (replyEditor) { setComposerValue(replyEditor, '', []); resetComposerUndo(replyEditor, ''); }
              return;
            }
            const matchedSkills = extractMatchedSkills(text, catalog?.skills ?? []);
            const skillRefs = matchedSkills.map(skill => ({ name: skill.name, path: skill.entryFilePath }));
            if (skillRefs.length) {
              await this.client.sendStageInput(item.stage.id, text, attachments, skillRefs);
            } else {
              await this.client.sendStageInput(item.stage.id, text, attachments);
            }
            this.drafts.delete(item.workItem.id); this.bumpSessionDraftRev(item.workItem.id); this.attachments.clear(scope); input.value = '';
            if (replyEditor) { setComposerValue(replyEditor, '', []); resetComposerUndo(replyEditor, ''); }
          });
          return;
        }
        // 普通消息 / 带附件消息：立即清空输入框并乐观展示待送达气泡，不置全局 busy 也不在 SSE 存活时重复全量拉取
        const takenAttachments = this.attachments.take(scope);
        const attachmentMetas = takenAttachments
          .filter(entry => entry.status === 'ready' && entry.meta)
          .map(entry => entry.meta!);
        if (takenAttachments.length) this.inflightTakenAttachments.add(takenAttachments);
        const minServerSeq = Math.max(
          0,
          ...item.session.pendingInputs.map(entry => entry.seq),
          ...item.session.rounds.flatMap(round => round.inputs.map(entry => entry.seq)),
        );
        this.drafts.delete(scope);
        this.bumpSessionDraftRev(scope);
        input.value = '';
        if (replyEditor) { setComposerValue(replyEditor, '', []); resetComposerUndo(replyEditor, ''); }
        this.sessionTokenSyncKey = '';
        const localId = `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${++this.optimisticSeq}`;
        const optimisticEntry: {
          localId: string;
          seq?: number;
          minServerSeq: number;
          text: string;
          at: string;
          attachments?: SessionAttachment[];
          rawAttachments?: ComposerAttachment[];
          attempt: number;
          failedError?: string;
        } = {
          localId,
          minServerSeq,
          text,
          at: new Date().toISOString(),
          attempt: item.stage.attempts,
          ...(attachmentMetas.length ? { attachments: attachmentMetas } : {}),
          ...(takenAttachments.length ? { rawAttachments: takenAttachments } : {}),
        };
        const queue = this.optimisticInputs.get(scope) ?? [];
        queue.push(optimisticEntry);
        this.optimisticInputs.set(scope, queue);
        this.error = '';
        this.render();
        const logEl = this.getSessionRefs(scope)?.log ?? this.root.querySelector<HTMLElement>('[data-session-log]');
        if (logEl) { this.scrollKeeper(logEl).stickToBottom(); this.syncScrollBottomButton(logEl); }
        void (async () => {
          try {
            const agentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop ?? '';
            const projectId = item.workItem.projectId;
            const catalog = text.includes('/') && agentId
              ? await this.slashCtrl.resolveCatalog('session', agentId, projectId, item.stage.id, item.stage.attempts)
              : agentId ? this.slashCtrl.cachedCatalog('session', agentId, projectId, item.stage.id, item.stage.attempts) : undefined;
            const matchedSkills = extractMatchedSkills(text, catalog?.skills ?? []);
            const skillRefs = matchedSkills.map(skill => ({ name: skill.name, path: skill.entryFilePath }));
            const result = skillRefs.length
              ? await this.client.sendStageInput(item.stage.id, text, attachments, skillRefs, localId)
              : await this.client.sendStageInput(item.stage.id, text, attachments, [], localId);
            this.inflightTakenAttachments.delete(takenAttachments);
            this.attachments.release(takenAttachments);
            if (this.lifetime.signal.aborted) return;
            if (result && typeof result.seq === 'number') optimisticEntry.seq = result.seq;
            const latestItem = this.data?.items.find(candidate => candidate.workItem.id === scope);
            if (latestItem) this.pruneOptimisticInputs(latestItem);
            if (!this.sessionStreamLive || this.sessionStreamStageId !== item.stage.id || item.stage.status !== 'claimed' || result?.seq === 0) {
              await this.refresh();
            } else {
              this.render();
            }
          } catch (error) {
            this.inflightTakenAttachments.delete(takenAttachments);
            if (this.lifetime.signal.aborted) {
              this.attachments.release(takenAttachments);
              return;
            }
            const errMsg = String((error as Error)?.message ?? error ?? '发送失败');
            const isNetErr = !this.online || /fetch|network|load failed|timeout|econn|offline|socket|aborted/i.test(errMsg);
            if (isNetErr) {
              optimisticEntry.failedError = '网络异常，送达状态未确认';
              this.error = '';
              this.render();
              return;
            }
            const cur = this.optimisticInputs.get(scope);
            if (cur) {
              const next = cur.filter(entry => entry.localId !== localId);
              if (next.length) this.optimisticInputs.set(scope, next);
              else this.optimisticInputs.delete(scope);
            }
            if (takenAttachments.length) this.attachments.restore(scope, takenAttachments);
            if (text && !this.drafts.get(scope)) {
              this.drafts.set(scope, text);
              if (this.selected === scope) {
                const liveRefs = this.getSessionRefs(scope);
                const liveInput = liveRefs?.input ?? this.root.querySelector<HTMLTextAreaElement>('[data-session-compose] textarea');
                const liveEditor = liveRefs ? liveRefs.replyEditor : this.root.querySelector<HTMLElement>('[data-composer-editor="session"]');
                if (liveInput && !liveInput.value) liveInput.value = text;
                if (liveEditor && !readComposerValue(liveEditor)) {
                  setComposerValue(liveEditor, text, this.slashCtrl.skillsForScope('session'), { forceAll: true });
                  resetComposerUndo(liveEditor, text);
                }
              }
            }
            this.error = errMsg;
            this.render();
          }
        })();
      }
    }, { signal });
    document.addEventListener('keydown', event => {
      if (event.key === 'Enter' && (event.target as Element).matches('[data-session-palette] input')) {
        event.preventDefault(); this.root.querySelector<HTMLButtonElement>('[data-jump-session]')?.click();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        if (!this.busy) this.requestSelect();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (!this.busy) this.openPalette();
      }
      // ⇧⌘O 添加本地项目；输入法组字中或已有弹窗时不响应
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'o') {
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        if (!this.root.querySelector('dialog[open]')) void this.addProjects();
        return;
      }
      // 键盘重排：聚焦项目行时 ⌥⇧↑ / ⌥⇧↓
      if (event.altKey && event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        const row = (event.target as Element).closest?.<HTMLElement>('[data-project-drag]');
        if (row) {
          event.preventDefault();
          const id = row.dataset.projectDrag!;
          const ids = cockpitProjects(this.data).map(project => project.id);
          const index = ids.indexOf(id);
          const neighbor = ids[index + (event.key === 'ArrowUp' ? -1 : 1)];
          if (index >= 0 && neighbor) {
            void this.moveProject(id, neighbor, event.key === 'ArrowUp' ? 'before' : 'after').then(() => {
              [...this.root.querySelectorAll<HTMLElement>('[data-project-drag]')].find(el => el.dataset.projectDrag === id)?.focus();
            });
          }
          return;
        }
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        if (this.handoffPalette && (event.target as Element | null)?.closest?.('[data-handoff-palette]')) {
          event.preventDefault();
          if (this.handoffPalette.customOpen) this.confirmHandoffCustomModel();
          else this.commitHandoffFromPalette();
          return;
        }
        const form = (event.target as Element).closest<HTMLFormElement>('form');
        if (form) { event.preventDefault(); this.slashCtrl.close(); if (!form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled) form.requestSubmit(); }
      }
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        const currentButton = (event.target as Element).closest<HTMLButtonElement>('[data-cockpit-nav] [data-session]');
        if (currentButton) {
          const buttons = [...this.root.querySelectorAll<HTMLButtonElement>('[data-cockpit-nav] [data-session]')];
          const index = buttons.indexOf(currentButton);
          const next = buttons[index + (event.key === 'ArrowUp' ? -1 : 1)];
          if (next) {
            event.preventDefault();
            const nextId = next.dataset.session!;
            this.requestSelect(nextId, {
              onAfterSelect: () => {
                [...this.root.querySelectorAll<HTMLButtonElement>('[data-cockpit-nav] [data-session]')].find(button => button.dataset.session === nextId)?.focus();
              },
            });
          }
        }
      }
      if (event.key === 'Escape') {
        if (event.isComposing || event.keyCode === 229) return;
        if (this.slashCtrl.handleEscape()) return;
        if (this.current && (this.goalEditing.has(this.current.workItem.id) || this.goalConfirmAgyClear.has(this.current.workItem.id))) {
          this.goalEditing.delete(this.current.workItem.id);
          this.goalConfirmAgyClear.delete(this.current.workItem.id);
          this.goalNotices.delete(this.current.workItem.id);
          this.render();
          return;
        }
        if (this.current && this.goalExpanded.get(this.current.workItem.id) && document.activeElement?.closest?.('[data-goal-dock]')) {
          this.goalExpanded.set(this.current.workItem.id, false);
          this.render();
          return;
        }
        if (this.composerAddPopover) { this.closeComposerAddPopover(true); return; }
        if (this.handoffPalette) {
          if (this.handoffPalette.customOpen) { this.cancelHandoffCustomModel(); return; }
          this.closeHandoffPalette(true);
          return;
        }
        if (this.collabPopoverScope) {
          const panel = this.collabPanel;
          if (panel && this.supportsCollaborationV3()) { this.leaveCollabPage(panel); return; }
          const prev = this.collabPopoverScope;
          this.collabPopoverScope = null;
          this.collabFocusedReviewerSlot = null;
          if (prev === 'new') this.syncNewCollabControl();
          else this.render();
          this.root.querySelector<HTMLElement>(`[data-collab-open-popover="${prev}"]`)?.focus();
          return;
        }
        if (this.collabIntervention && this.root.querySelector('.cv-intervene')) {
          this.collabIntervention = undefined; this.renderWorkbench();
          this.root.querySelector<HTMLElement>('[data-cv-tools]')?.focus(); return;
        }
        if (this.contextPopoverOpen) { this.contextPopoverOpen = false; this.render(); return; }
        if (this.sessionOverviewOpen) { this.sessionOverviewOpen = false; this.render(); this.root.querySelector<HTMLElement>('[data-session-overview-toggle]')?.focus(); return; }
        if (this.sessionMoreMenuOpen) { this.sessionMoreMenuOpen = false; this.escapeOptions = false; this.render(); return; }
        if (this.agentPopoverOpen) { this.closeAgentPopover(true); return; }
        if (this.projectPopoverOpen) { this.closeProjectPopover(true); return; }
        if (this.permissionPopover) { this.closePermissionPopover(true); return; }
        if (this.serviceTierPopover) { this.closeServiceTierPopover(true); return; }
        if (this.projectMenu) {
          const projectId = this.projectMenu.projectId;
          this.closeProjectMenu();
          [...this.root.querySelectorAll<HTMLButtonElement>('[data-project-menu-toggle]')].find(button => button.dataset.projectMenuToggle === projectId)?.focus();
          return;
        }
        if (this.contextMenu) {
          const id = this.contextMenu.workItemId;
          this.closeContextMenu();
          [...this.root.querySelectorAll<HTMLButtonElement>('[data-cockpit-nav] [data-session]')].find(button => button.dataset.session === id)?.focus();
          return;
        }
        if (this.confirmDialog) {
          if (!this.isConfirmDialogBusy()) this.cancelConfirmDialog();
          else event.preventDefault();
          return;
        }
        if (this.railPopover) { this.railPopover = null; this.renderRailState(); }
        if (this.modelEffortPopover) {
          this.modelEffortPopover = null;
          this.newCustomModelOpen = false;
          this.headerCustomModel.open = false;
          this.render();
        }
        if (this.wbOpenMenuOpen) { this.wbOpenMenuOpen = false; this.renderFile(); return; }
        if (!event.defaultPrevented && !(event.target as Element | null)?.closest?.('.cm-search')) {
          if (!this.closeFile() && !this.closeDelegationWorkbench()) this.closeDiff();
        }
        if (this.disarmSwitch()) return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        const active = activeWorkbenchTab(this.workbench);
        if (active?.kind === 'file' && (event.target as Element | null)?.closest?.('[data-session-file]')) {
          event.preventDefault();
          void this.saveFileTab(active.id);
          return;
        }
      }
      const navResizeHandle = (event.target as Element | null)?.closest?.<HTMLElement>('[data-nav-resize]');
      if (navResizeHandle && !this.navCollapsed && this.activeView !== 'skills') {
        const bodyWidth = (this.getShellRefs()?.body ?? this.root.querySelector<HTMLElement>('[data-cockpit-body]'))?.getBoundingClientRect().width;
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          this.updateNavWidth(this.navWidthPx - 16, true, bodyWidth);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          this.updateNavWidth(this.navWidthPx + 16, true, bodyWidth);
        } else if (event.key === 'Home' || event.key === '0' || event.key === 'Enter') {
          event.preventDefault();
          this.updateNavWidth(NAV_DEFAULT_WIDTH_PX, true, bodyWidth);
        }
      }
      const resizeHandle = (event.target as Element | null)?.closest?.<HTMLElement>('[data-workbench-resize]');
      if (resizeHandle && this.workbench.open && !this.workbench.maximized) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          this.updateWorkbenchWidth(this.workbenchWidthPct + 2, true);
        } else if (event.key === 'ArrowRight') {
          event.preventDefault();
          this.updateWorkbenchWidth(this.workbenchWidthPct - 2, true);
        } else if (event.key === 'Home' || event.key === '0') {
          event.preventDefault();
          this.updateWorkbenchWidth(WORKBENCH_DEFAULT_WIDTH_PCT, true);
        }
      }
    }, { signal });
    this.root.addEventListener('pointerdown', event => {
      const navHandle = (event.target as Element | null)?.closest?.<HTMLElement>('[data-nav-resize]');
      if (navHandle) {
        this.startNavResize(event as PointerEvent, navHandle);
        return;
      }
      const handle = (event.target as Element | null)?.closest?.<HTMLElement>('[data-workbench-resize]');
      if (handle) this.startWorkbenchResize(event as PointerEvent, handle);
    }, { signal });
    this.root.addEventListener('dblclick', event => {
      const navHandle = (event.target as Element | null)?.closest?.<HTMLElement>('[data-nav-resize]');
      if (navHandle && !this.navCollapsed && this.activeView !== 'skills') {
        event.preventDefault();
        const bodyWidth = (this.getShellRefs()?.body ?? this.root.querySelector<HTMLElement>('[data-cockpit-body]'))?.getBoundingClientRect().width;
        this.updateNavWidth(NAV_DEFAULT_WIDTH_PX, true, bodyWidth);
        return;
      }
      const handle = (event.target as Element | null)?.closest?.<HTMLElement>('[data-workbench-resize]');
      if (handle && this.workbench.open && !this.workbench.maximized) {
        event.preventDefault();
        this.updateWorkbenchWidth(WORKBENCH_DEFAULT_WIDTH_PCT, true);
      }
    }, { signal });
  }
  /** 元素所在输入框的附件范围：新建会话为 'new'，会话里为当前工作项 id；不在输入框里返回 undefined */
  private composerScope(element: Element): string | undefined {
    const form = element.closest('form');
    if (form?.hasAttribute('data-session-new')) return 'new';
    if (form?.hasAttribute('data-session-compose')) return this.selected;
    return undefined;
  }
  /** 加入附件；数量、大小不合规的写在反馈里，其余照常上传 */
  private addAttachments(scope: string, files: File[], source: 'paste' | 'drop' | 'pick'): void {
    const problem = this.attachments.add(scope, files, source);
    if (problem) { this.error = `没有加入：${problem}`; this.render(); }
  }
  /** 发送前的附件核对：还在上传或有失败的附件时不发送，返回提示 */
  private attachmentBlock(scope: string): string | undefined {
    if (this.attachments.uploading(scope)) return '附件还在上传，稍等再发送';
    if (this.attachments.failed(scope)) return '有附件没上传成功，移除后再发送';
    return undefined;
  }
  /** 重画某个输入框上方的附件小卡片；内容不变时不动 DOM（保留缩略图，不闪） */
  private renderComposerAttachments(scope: string): void {
    const sessionSlot = this.getSessionRefs(scope)?.attachmentsSlot;
    const slot = (sessionSlot && sessionSlot.dataset.composerAttachments === scope ? sessionSlot : undefined)
      ?? [...this.root.querySelectorAll<HTMLElement>('[data-composer-attachments]')].find(element => element.dataset.composerAttachments === scope);
    if (!slot) return;
    const list = this.attachments.list(scope);
    const key = JSON.stringify(list.map(item => [item.key, item.status, item.error, item.kind]));
    if (slot.dataset.key === key) return;
    slot.dataset.key = key;
    slot.innerHTML = composerAttachmentsHtml(list);
    slot.hidden = !list.length;
  }
  /** 取回图片附件的内容生成 blob: 地址；LRU 限容并回收旧 URL，失败时下次重试 */
  private attachmentPreview(id: string): Promise<string> {
    const existing = this.attachmentPreviews.get(id);
    if (existing) {
      this.attachmentPreviews.delete(id);
      this.attachmentPreviews.set(id, existing);
      return existing;
    }
    const preview = this.client.attachmentBlob(id).then(blob => URL.createObjectURL(blob));
    preview.catch(() => {
      if (this.attachmentPreviews.get(id) === preview) this.attachmentPreviews.delete(id);
    });
    this.attachmentPreviews.set(id, preview);
    while (this.attachmentPreviews.size > 32) {
      const oldestKey = this.attachmentPreviews.keys().next().value;
      if (oldestKey === undefined || oldestKey === id) break;
      const oldest = this.attachmentPreviews.get(oldestKey);
      this.attachmentPreviews.delete(oldestKey);
      if (oldest) void oldest.then(url => URL.revokeObjectURL(url), () => undefined);
    }
    return preview;
  }
  /** 给回放里的图片附件填上预览；读不到的标成「已清理」 */
  private hydrateAttachmentPreviews(root: ParentNode): void {
    for (const image of root.querySelectorAll<HTMLImageElement>('img[data-attachment-image]')) {
      void this.attachmentPreview(image.dataset.attachmentImage!).then(url => {
        if (this.lifetime.signal.aborted || !image.isConnected) return;
        image.src = url;
      }, () => {
        if (this.lifetime.signal.aborted || !image.isConnected) return;
        image.closest('.session-attachment')?.classList.add('is-missing');
        image.replaceWith(Object.assign(image.ownerDocument.createElement('span'), { textContent: '图片已清理', className: 'setup-note' }));
      });
    }
  }
  /** 在查看框里打开一张图片附件 */
  private openAttachment(id: string, name: string): void {
    this.showImage(this.attachmentPreview(id), name, '图片已清理');
  }
  /** 图片查看框：附件与 worktree 里的图片共用；按单调序号防止慢响应覆盖新打开的图片 */
  private showImage(preview: Promise<string>, name: string, missing: string): void {
    const dialog = this.root.querySelector<HTMLDialogElement>('[data-attachment-viewer]')!;
    const seq = ++this.imageViewerSeq;
    dialog.dataset.viewerSeq = String(seq);
    dialog.innerHTML = `<figure><img alt="${esc(name)}"><figcaption>${esc(name)}</figcaption></figure><button class="btn-line" type="button" data-attachment-viewer-close>关闭</button>`;
    void preview.then(url => {
      if (this.lifetime.signal.aborted || this.imageViewerSeq !== seq || !dialog.isConnected) return;
      const img = dialog.querySelector('img');
      if (img) img.src = url;
    }, () => {
      if (this.lifetime.signal.aborted || this.imageViewerSeq !== seq || !dialog.isConnected) return;
      const fig = dialog.querySelector('figure');
      if (fig) fig.textContent = missing;
    });
    if (!dialog.open) dialog.showModal?.();
  }

  /** 点了回复里的链接：网页交给系统浏览器，文件在查看框里打开，回复里的图片直接放大 */
  private openLink(anchor: HTMLAnchorElement): void {
    const kind = anchor.dataset.linkKind;
    const target = kind === 'file' && anchor.dataset.filePath !== undefined
      ? { kind: 'file' as const, path: anchor.dataset.filePath, ...(anchor.dataset.fileLine ? { line: Number(anchor.dataset.fileLine) } : {}), ...(anchor.dataset.fileEnd ? { endLine: Number(anchor.dataset.fileEnd) } : {}) }
      : classifyHref(anchor.getAttribute('href') ?? '');
    if (target.kind === 'web') {
      void this.opener.url(target.url).catch(error => { this.error = `打开链接失败：${(error as Error).message ?? error}`; this.render(); });
      return;
    }
    if (target.kind !== 'file') return;
    if (anchor.closest('[data-cockpit-skills-host]')) {
      this.skillsCtrl?.openRelativeSkillFile(target.path);
      return;
    }
    if (anchor.classList.contains('session-file-image')) { this.openFileImage(target.path); return; }
    void this.openFile(target, anchor);
  }

  private updateActiveFileTab(updater: (tab: WorkbenchFileTab) => WorkbenchFileTab): void {
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind !== 'file') return;
    const updated = updater(active);
    const tabs = this.workbench.tabs.map(tab => tab.id === active.id ? updated : tab);
    this.file = updated;
    this.setWorkbenchState({ ...this.workbench, tabs });
  }

  private canEditFileTab(tab: WorkbenchFileTab): { editable: boolean; readOnlyReason?: string } {
    if (tab.result?.kind !== 'text') return { editable: false };
    const item = this.current;
    if (item?.session.state === 'running') {
      return { editable: false, readOnlyReason: readOnlyReasonMessage('running', true) };
    }
    if (item?.workItem.archivedAt) {
      return { editable: false, readOnlyReason: readOnlyReasonMessage('archived') };
    }
    if (item?.session.state === 'accepted') {
      return { editable: false, readOnlyReason: readOnlyReasonMessage('accepted') };
    }
    if (item?.session.state === 'elsewhere') {
      return { editable: false, readOnlyReason: readOnlyReasonMessage('elsewhere') };
    }
    if (item && isWorktreeUnloaded(item)) {
      return { editable: false, readOnlyReason: readOnlyReasonMessage('unloaded') };
    }
    if (!this.online) {
      return { editable: false, readOnlyReason: '当前离线，暂时只读' };
    }
    if (tab.result.writable !== true || !tab.result.etag) {
      return { editable: false, readOnlyReason: readOnlyReasonMessage(tab.result.readOnlyReason) };
    }
    return { editable: true };
  }

  private updateFileTabById(tabId: string, updater: (tab: WorkbenchFileTab) => WorkbenchFileTab): void {
    let found = false;
    const tabs = this.workbench.tabs.map(tab => {
      if (tab.kind !== 'file' || tab.id !== tabId) return tab;
      found = true;
      return updater(tab);
    });
    if (!found) return;
    this.setWorkbenchState({ ...this.workbench, tabs });
  }

  private onFileEditorChange(tabId: string, nextDoc: string, meta: { canUndo: boolean; canRedo: boolean }): void {
    const existing = this.workbench.tabs.find(tab => tab.kind === 'file' && tab.id === tabId) as WorkbenchFileTab | undefined;
    if (!existing || existing.result?.kind !== 'text') return;
    const dirty = nextDoc !== existing.result.content;
    const updated: WorkbenchFileTab = {
      ...existing,
      draftContent: dirty ? nextDoc : undefined,
      dirty,
      canUndo: meta.canUndo,
      canRedo: meta.canRedo,
      saveError: undefined,
      ...(dirty ? { note: undefined } : {}),
    };
    this.workbench = {
      ...this.workbench,
      tabs: this.workbench.tabs.map(tab => tab.id === tabId ? updated : tab),
    };
    this.renderWorkbench();
    if (dirty && this.wbAutoSave && !updated.conflict) {
      this.scheduleAutoSave(tabId);
    } else if (!dirty) {
      this.clearAutoSaveTimer(tabId);
    }
  }

  private scheduleAutoSave(tabId: string): void {
    this.clearAutoSaveTimer(tabId);
    const timer = setTimeout(() => {
      this.wbAutoSaveTimers.delete(tabId);
      if (this.lifetime.signal.aborted) return;
      if (this.confirmDialog?.kind === 'workbench-unsaved') return;
      const tab = this.workbench.tabs.find(t => t.kind === 'file' && t.id === tabId) as WorkbenchFileTab | undefined;
      if (!tab || !tab.dirty || tab.saving || tab.conflict) return;
      if (!this.canEditFileTab(tab).editable) return;
      void this.saveFileTab(tabId);
    }, WORKBENCH_AUTOSAVE_DEBOUNCE_MS);
    this.wbAutoSaveTimers.set(tabId, timer);
  }

  private toggleWorkbenchAutoSave(): void {
    this.wbAutoSave = saveWorkbenchAutoSave(!this.wbAutoSave);
    if (this.wbAutoSave) {
      for (const tab of dirtyFileTabs(this.workbench)) {
        if (!tab.saving && !tab.conflict && this.canEditFileTab(tab).editable) {
          this.scheduleAutoSave(tab.id);
        }
      }
    } else {
      for (const tabId of [...this.wbAutoSaveTimers.keys()]) this.clearAutoSaveTimer(tabId);
    }
    this.renderFile();
  }

  private async saveFileTab(tabId: string, options: { expectedEtagOverride?: string } = {}): Promise<boolean> {
    this.clearAutoSaveTimer(tabId);
    const item = this.current;
    const initialTab = this.workbench.tabs.find(candidate => candidate.kind === 'file' && candidate.id === tabId) as WorkbenchFileTab | undefined;
    if (!item || !initialTab || initialTab.result?.kind !== 'text') return false;
    const textResult = initialTab.result;
    if (initialTab.saving) {
      const inflight = this.wbSavingPromises.get(tabId);
      if (!inflight) return false;
      const inflightOk = await inflight;
      if (!inflightOk || this.current?.workItem.id !== item.workItem.id) return false;
      const latestTab = this.workbench.tabs.find(candidate => candidate.kind === 'file' && candidate.id === tabId) as WorkbenchFileTab | undefined;
      if (!latestTab || (!latestTab.dirty && !options.expectedEtagOverride)) return true;
      return this.saveFileTab(tabId, options);
    }
    const { editable, readOnlyReason } = this.canEditFileTab(initialTab);
    if (!editable) {
      if (readOnlyReason) {
        this.updateFileTabById(tabId, cur => ({ ...cur, saveError: readOnlyReason }));
      }
      return false;
    }
    const expectedEtag = options.expectedEtagOverride ?? textResult.etag;
    if (!expectedEtag) return false;
    const contentToSave = initialTab.draftContent ?? textResult.content;
    if (!initialTab.dirty && !options.expectedEtagOverride) return true;

    this.updateFileTabById(tabId, cur => ({ ...cur, saving: true, saveError: undefined, note: undefined }));
    const run = (async (): Promise<boolean> => {
      try {
        const outcome = await this.client.writeSessionFile(item.stage.id, item.stage.attempts, {
          path: textResult.path,
          content: contentToSave,
          expectedEtag,
        });
        if (this.current?.workItem.id !== item.workItem.id) return false;
        if (outcome.ok) {
          this.updateFileTabById(tabId, cur => {
            if (cur.result?.kind !== 'text') return { ...cur, saving: false };
            const stillEditedDuringSave = cur.draftContent !== undefined && cur.draftContent !== contentToSave;
            return {
              ...cur,
              result: {
                ...cur.result,
                content: contentToSave,
                etag: outcome.etag,
                size: outcome.size,
                mtimeMs: outcome.mtimeMs,
              },
              draftContent: stillEditedDuringSave ? cur.draftContent : undefined,
              dirty: stillEditedDuringSave,
              saving: false,
              saveError: undefined,
              conflict: undefined,
              conflictViewingDiff: false,
              externalUpdatePending: false,
              originalContent: undefined,
              note: '已保存',
            };
          });
          if (this.wbTreeOpen) void this.loadWorkbenchTree(true);
          return true;
        }
        if ('conflict' in outcome && outcome.conflict) {
          this.updateFileTabById(tabId, cur => ({
            ...cur,
            saving: false,
            conflict: outcome,
            externalUpdatePending: false,
            saveError: undefined,
          }));
          return false;
        }
        return false;
      } catch (error) {
        if (this.current?.workItem.id !== item.workItem.id) return false;
        this.updateFileTabById(tabId, cur => ({
          ...cur,
          saving: false,
          saveError: `保存失败：${(error as Error).message}`,
        }));
        return false;
      }
    })();
    this.wbSavingPromises.set(tabId, run);
    try {
      return await run;
    } finally {
      if (this.wbSavingPromises.get(tabId) === run) this.wbSavingPromises.delete(tabId);
    }
  }

  private toggleConflictDiff(): void {
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind !== 'file' || !active.conflict) return;
    this.updateActiveFileTab(tab => ({ ...tab, conflictViewingDiff: !tab.conflictViewingDiff }));
  }

  private reloadFromConflict(): void {
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind !== 'file' || !active.conflict || active.result?.kind !== 'text') return;
    const { conflict } = active;
    this.clearAutoSaveTimer(active.id);
    this.updateActiveFileTab(tab => {
      if (tab.result?.kind !== 'text') return tab;
      return {
        ...tab,
        result: {
          ...tab.result,
          content: conflict.currentContent,
          etag: conflict.currentEtag,
          size: conflict.currentSize,
          mtimeMs: conflict.currentMtimeMs,
        },
        draftContent: undefined,
        dirty: false,
        canUndo: false,
        canRedo: false,
        conflict: undefined,
        conflictViewingDiff: false,
        externalUpdatePending: false,
        originalContent: undefined,
        saveError: undefined,
        note: '已加载磁盘最新版本',
      };
    });
  }

  private overwriteConflict(): void {
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind !== 'file' || !active.conflict) return;
    void this.saveFileTab(active.id, { expectedEtagOverride: active.conflict.currentEtag });
  }

  private onFileEditorSelectLines(tabId: string, range: WorkbenchLineRange | null): void {
    const existing = this.workbench.tabs.find(tab => tab.kind === 'file' && tab.id === tabId) as WorkbenchFileTab | undefined;
    if (!existing) return;
    const prev = existing.selectedLines;
    if ((!prev && !range) || (prev && range && prev.start === range.start && prev.end === range.end)) return;
    const updated: WorkbenchFileTab = { ...existing, selectedLines: range };
    this.workbench = {
      ...this.workbench,
      tabs: this.workbench.tabs.map(tab => tab.id === tabId ? updated : tab),
    };
    if (activeWorkbenchTab(this.workbench)?.id === tabId) {
      this.file = updated;
      this.syncFileEditorOverlay(updated);
    }
  }

  private syncFileEditorOverlay(state: WorkbenchFileTab): void {
    const target = this.root.querySelector<HTMLElement>('[data-session-file]');
    if (!target) return;
    const quoteBar = target.querySelector<HTMLElement>('[data-wb-quote-bar]');
    const undoCapsule = target.querySelector<HTMLElement>('[data-wb-undo-capsule]');
    const isText = state.result?.kind === 'text' && !state.error && !(state.rendered && /\.(md|markdown|mdx)$/i.test(state.result.path));
    if (quoteBar) {
      const sel = isText ? state.selectedLines : null;
      quoteBar.hidden = !sel;
      if (sel) {
        const label = sel.end > sel.start ? `第 ${sel.start}–${sel.end} 行` : `第 ${sel.start} 行`;
        const quoteKey = `${state.id}:${sel.start}:${sel.end}`;
        if (quoteBar.dataset.quoteKey !== quoteKey) {
          quoteBar.dataset.quoteKey = quoteKey;
          quoteBar.innerHTML = `<span class="wb-quote-range n">${label}</span><button type="button" class="wb-quote-btn" data-wb-quote-selection>${WB_ICONS.quote}<span>引用到对话</span></button>`;
        }
      }
    }
    if (undoCapsule) {
      const { editable } = this.canEditFileTab(state);
      const showCapsule = isText && (editable || Boolean(state.canUndo) || Boolean(state.canRedo));
      undoCapsule.hidden = !showCapsule;
      if (showCapsule) {
        const undoBtn = undoCapsule.querySelector<HTMLButtonElement>('[data-wb-undo]');
        const redoBtn = undoCapsule.querySelector<HTMLButtonElement>('[data-wb-redo]');
        if (undoBtn) undoBtn.disabled = !editable || !state.canUndo;
        if (redoBtn) redoBtn.disabled = !editable || !state.canRedo;
      }
    }
  }

  private quoteSelectedLinesToComposer(): void {
    const item = this.current;
    const active = activeWorkbenchTab(this.workbench);
    if (!item || active?.kind !== 'file' || active.result?.kind !== 'text' || !active.selectedLines) return;
    const editor = this.root.querySelector<HTMLElement>('[data-composer-editor="session"]');
    if (!editor || isComposerDisabled(editor)) return;
    const quote = formatFileLineQuote(active.result.path, active.selectedLines.start, active.selectedLines.end);
    const currentText = readComposerValue(editor);
    const currentSel = document.activeElement === editor ? getComposerSelection(editor) : undefined;
    recordComposerUndo(editor, currentText, currentSel?.start ?? currentText.length, currentSel?.end ?? currentText.length, false);
    const { text, cursor } = insertQuoteIntoText(currentText, quote, currentSel);
    this.drafts.set(item.workItem.id, text);
    setComposerValue(editor, text, this.slashCtrl.skillsForScope('session'), { cursor, forceAll: true });
    recordComposerUndo(editor, text, cursor, cursor, false);
    this.syncPrimaryButton();
    this.onFileEditorSelectLines(active.id, null);
    editor.focus();
  }

  private maybeHotReloadOpenFiles(item: CockpitItem): void {
    const sig = JSON.stringify([
      item.workItem.id,
      item.stage.attempts,
      item.session.state,
      item.session.history?.totalRounds ?? item.session.rounds.at(-1)?.number ?? item.session.rounds.length,
      item.session.rounds.at(-1)?.state ?? '',
      item.session.rounds.at(-1)?.diff?.index ?? 0,
      item.session.changes?.files ?? 0,
      item.session.changes?.additions ?? 0,
      item.session.changes?.deletions ?? 0,
    ]);
    if (!this.wbHotReloadSig) {
      this.wbHotReloadSig = sig;
      return;
    }
    if (sig === this.wbHotReloadSig) return;
    this.wbHotReloadSig = sig;
    if (!this.workbench.open || item.session.state === 'running') return;
    void this.refreshOpenFilesFromDisk(item);
    if (this.wbTreeOpen) void this.loadWorkbenchTree(true);
  }

  private async refreshOpenFilesFromDisk(item: CockpitItem): Promise<void> {
    const openTextTabs = this.workbench.tabs.filter(
      (tab): tab is WorkbenchFileTab => tab.kind === 'file' && tab.workItemId === item.workItem.id && tab.result?.kind === 'text' && !tab.saving,
    );
    if (!openTextTabs.length) return;
    const req = ++this.wbHotReloadRequest;
    await Promise.all(openTextTabs.map(async tab => {
      if (tab.result?.kind !== 'text') return;
      const targetPath = tab.result.path;
      let fresh: WorktreeFile;
      try {
        fresh = await this.client.sessionFile(item.stage.id, item.stage.attempts, targetPath);
      } catch {
        return;
      }
      if (req !== this.wbHotReloadRequest || this.current?.workItem.id !== item.workItem.id || fresh.kind !== 'text') return;
      const latestTab = this.workbench.tabs.find(candidate => candidate.kind === 'file' && candidate.id === tab.id) as WorkbenchFileTab | undefined;
      if (!latestTab || latestTab.result?.kind !== 'text') return;
      const changed = (fresh.etag && latestTab.result.etag && fresh.etag !== latestTab.result.etag)
        || fresh.content !== latestTab.result.content;
      if (!changed) return;

      if (latestTab.dirty) {
        this.updateFileTabById(tab.id, cur => ({ ...cur, externalUpdatePending: true }));
        return;
      }

      const changedLines = computeChangedLines(latestTab.result.content, fresh.content);
      const prevTimer = this.wbFlashTimers.get(tab.id);
      if (prevTimer !== undefined) clearTimeout(prevTimer);
      this.updateFileTabById(tab.id, cur => ({
        ...cur,
        result: fresh,
        originalContent: undefined,
        flashChangedLines: changedLines,
        externalUpdatePending: false,
        note: '文件已随 Agent 改动自动更新',
      }));
      if (changedLines.length) {
        const timer = setTimeout(() => {
          this.wbFlashTimers.delete(tab.id);
          if (this.lifetime.signal.aborted) return;
          this.updateFileTabById(tab.id, cur => ({ ...cur, flashChangedLines: undefined }));
        }, 2400);
        this.wbFlashTimers.set(tab.id, timer);
      }
    }));
  }

  private async reloadExternalFileUpdate(): Promise<void> {
    const item = this.current;
    const active = activeWorkbenchTab(this.workbench);
    if (!item || active?.kind !== 'file' || active.result?.kind !== 'text') return;
    const tabId = active.id;
    const targetPath = active.result.path;
    this.clearAutoSaveTimer(tabId);
    try {
      const fresh = await this.client.sessionFile(item.stage.id, item.stage.attempts, targetPath);
      if (this.current?.workItem.id !== item.workItem.id || fresh.kind !== 'text') return;
      this.updateFileTabById(tabId, cur => ({
        ...cur,
        result: fresh,
        draftContent: undefined,
        dirty: false,
        canUndo: false,
        canRedo: false,
        conflict: undefined,
        conflictViewingDiff: false,
        externalUpdatePending: false,
        originalContent: undefined,
        saveError: undefined,
        note: '已加载磁盘最新版本',
      }));
    } catch (error) {
      this.updateFileTabById(tabId, cur => ({ ...cur, saveError: `重新加载失败：${(error as Error).message}` }));
    }
  }

  /** 在右侧工作台里打开 worktree 的文件或目录；`ref.line` 给出时滚到那一行并标出 */
  private async openFile(ref: FileRef, trigger?: HTMLElement): Promise<void> {
    const item = this.current;
    if (!item) return;
    const request = ++this.fileRequest;
    this.fileDiffRequest++;
    const fromFileView = Boolean(trigger?.closest('[data-session-file]'));
    if (trigger && !fromFileView) this.fileTrigger = trigger;
    this.ensureExternalApps();
    this.wbOpenMenuOpen = false;

    const initialId = fileTabId(ref.path);
    const existingDirty = this.workbench.tabs.find(
      (tab): tab is WorkbenchFileTab => tab.kind === 'file' && tab.id === initialId && Boolean(tab.dirty),
    );
    if (existingDirty) {
      const updated: WorkbenchFileTab = { ...existingDirty, ref, ...(ref.line ? { rendered: false } : {}) };
      this.setWorkbenchState(upsertWorkbenchTab(this.workbench, updated));
      if (ref.line) this.editorHost?.scrollToLine(ref.line, ref.endLine);
      this.root.querySelector<HTMLElement>('[data-session-file]:not([hidden])')?.focus({ preventScroll: true });
      return;
    }

    const nextTab: WorkbenchFileTab = {
      kind: 'file',
      id: initialId,
      workItemId: item.workItem.id,
      stageId: item.stage.id,
      attempt: item.stage.attempts,
      ref,
      rendered: !ref.line,
      loading: true,
      diffMode: 'none',
    };

    const currentActive = activeWorkbenchTab(this.workbench);
    if (fromFileView && currentActive?.kind === 'file' && !isFileTabDirty(currentActive)) {
      // 在文件视图内部点面包屑 / 目录项 / 文档相对链接：就地替换当前文件 Tab，保持单次 Esc 关闭体验
      const replaced = this.workbench.tabs
        .filter(tab => tab.id === currentActive.id || tab.id !== initialId)
        .map(tab => tab.id === currentActive.id ? nextTab : tab);
      this.setWorkbenchState({ ...this.workbench, open: true, tabs: replaced, activeTabId: initialId });
    } else {
      this.setWorkbenchState(upsertWorkbenchTab(this.workbench, nextTab));
    }
    this.root.querySelector<HTMLElement>('[data-session-file]:not([hidden])')?.focus({ preventScroll: true });

    let result: WorktreeFile | undefined;
    let error: string | undefined;
    try { result = await this.client.sessionFile(item.stage.id, item.stage.attempts, ref.path); }
    catch (failure) { error = (failure as Error).message; }
    if (request !== this.fileRequest || this.current?.workItem.id !== item.workItem.id) return;

    const existing = this.workbench.tabs.find(tab => tab.kind === 'file' && tab.id === initialId) as WorkbenchFileTab | undefined;
    if (!existing) return;
    const resolvedId = result ? fileTabId(result.path) : initialId;
    const finished: WorkbenchFileTab = {
      ...existing,
      id: resolvedId,
      loading: false,
      ...(result ? { result } : {}),
      ...(error ? { error } : {}),
    };
    const nextTabs = this.workbench.tabs
      .filter(tab => tab.id === initialId || tab.id !== resolvedId)
      .map(tab => tab.id === initialId ? finished : tab);
    const nextActiveId = this.workbench.activeTabId === initialId ? resolvedId : this.workbench.activeTabId;
    this.setWorkbenchState({ ...this.workbench, tabs: nextTabs, activeTabId: nextActiveId });
    this.root.querySelector<HTMLElement>('[data-session-file] .is-target')?.scrollIntoView?.({ block: 'center' });
  }

  private renderFile(): void {
    const target = this.root.querySelector<HTMLElement>('[data-session-file]');
    const active = activeWorkbenchTab(this.workbench);
    const state = active?.kind === 'file' ? active : this.file;
    if (!target || !state || state.workItemId !== this.current?.workItem.id) return;
    target.hidden = false;

    if (!target.querySelector('[data-wb-file-chrome]')) {
      target.innerHTML = `<div class="wb-file-chrome" data-wb-file-chrome></div><div class="session-file-body" data-wb-file-body><div class="wb-file-static" data-wb-file-static></div><div class="wb-editor-host" data-wb-editor-host hidden></div><div class="wb-quote-bar" data-wb-quote-bar hidden></div><div class="wb-undo-capsule" data-wb-undo-capsule hidden><button type="button" class="wb-capsule-btn" data-wb-undo aria-label="撤销" title="撤销（⌘Z）">${WB_ICONS.undo}</button><button type="button" class="wb-capsule-btn" data-wb-redo aria-label="重做" title="重做（⇧⌘Z）">${WB_ICONS.redo}</button></div></div>`;
    }
    const chromeEl = target.querySelector<HTMLElement>('[data-wb-file-chrome]')!;
    const staticEl = target.querySelector<HTMLElement>('[data-wb-file-static]')!;
    const hostEl = target.querySelector<HTMLElement>('[data-wb-editor-host]')!;

    const { result, ref } = state;
    const directory = result?.kind === 'directory';
    const crumbs = result ? pathCrumbs(result.path) : [];
    const title = result
      ? `<nav class="session-file-crumbs" aria-label="路径"><button class="btn-ghost" type="button" data-file-open-path=".">worktree</button>${crumbs.map((crumb, index) => `<span aria-hidden="true">/</span>${index < crumbs.length - 1 ? `<button class="btn-ghost" type="button" data-file-open-path="${esc(crumb.path)}">${esc(crumb.name)}</button>` : `<strong>${esc(crumb.name)}${directory ? '/' : ''}</strong>`}`).join('')}</nav>`
      : `<strong><code>${esc(ref.path)}</code></strong>`;
    const unloaded = Boolean(this.current && isWorktreeUnloaded(this.current));
    const isGitRepo = this.current?.session.workspace?.isGitRepo !== false;
    const markdown = result?.kind === 'text' && /\.(md|markdown|mdx)$/i.test(result.path);
    const useEditor = Boolean(!state.error && result && result.kind === 'text' && !(markdown && state.rendered));
    const canOpenNative = Boolean(this.opener.canOpenPaths && this.current?.session.worktree && !unloaded && result);
    const { editable, readOnlyReason } = this.canEditFileTab(state);

    const toggleMd = markdown
      ? `<button class="btn-line wb-tool-btn" type="button" data-file-rendered="${state.rendered ? 'false' : 'true'}">${state.rendered ? '看源码' : '看排版'}</button>`
      : '';
    const saveControls = useEditor && editable
      ? `<button class="btn-line wb-tool-btn${state.dirty ? ' is-primary' : ''}" type="button" data-wb-save title="保存（⌘S）"${state.dirty && !state.saving ? '' : ' disabled'}>${state.saving ? '保存中…' : '保存'}</button><button class="wb-autosave-toggle${this.wbAutoSave ? ' is-active' : ''}" type="button" data-wb-toggle-autosave aria-pressed="${this.wbAutoSave ? 'true' : 'false'}" title="${this.wbAutoSave ? '已开启 800ms 自动防抖保存' : '当前为手动 ⌘S 保存，点击开启自动保存'}">自动保存</button>`
      : '';
    const diffActive = state.diffMode !== 'none';
    const diffToggle = useEditor && isGitRepo && !state.conflict
      ? `<button class="btn-line wb-tool-btn${diffActive ? ' is-active' : ''}" type="button" data-wb-toggle-diff aria-pressed="${diffActive ? 'true' : 'false'}"${state.diffLoading ? ' disabled' : ''}>${WB_ICONS.diff}<span>${state.diffLoading ? '读取更改…' : '显示更改'}</span></button>`
      : '';
    const diffModeSeg = useEditor && diffActive && !state.conflict
      ? `<span class="wb-diff-seg" role="group" aria-label="对比布局"><button type="button" class="wb-seg-btn${state.diffMode === 'unified' ? ' is-active' : ''}" data-wb-diff-mode="unified" aria-pressed="${state.diffMode === 'unified' ? 'true' : 'false'}">内联</button><button type="button" class="wb-seg-btn${state.diffMode === 'split' ? ' is-active' : ''}" data-wb-diff-mode="split" aria-pressed="${state.diffMode === 'split' ? 'true' : 'false'}">分栏</button></span>`
      : '';
    const findBtn = useEditor
      ? `<button class="wb-icon-btn" type="button" data-wb-find aria-label="在文件中查找" title="在文件中查找（⌘F）">${WB_ICONS.search}</button>`
      : '';
    const openMenu = canOpenNative
      ? `<span class="wb-open-anchor"><button class="btn-line wb-tool-btn wb-open-trigger${this.wbOpenMenuOpen ? ' is-open' : ''}" type="button" data-wb-open-menu-toggle aria-expanded="${this.wbOpenMenuOpen ? 'true' : 'false'}" aria-haspopup="menu">打开 ${WB_ICONS.chevronDown}</button><div class="wb-open-menu" data-wb-open-menu role="menu"${this.wbOpenMenuOpen ? '' : ' hidden'}><button class="wb-open-menu-item" type="button" role="menuitem" data-file-native="reveal" data-wb-open-app="finder">在 Finder 中显示</button>${directory ? '' : '<button class="wb-open-menu-item" type="button" role="menuitem" data-file-native="open" data-wb-open-app="default">用默认应用打开</button>'}${this.availableExternalApps.includes('vscode') ? '<button class="wb-open-menu-item" type="button" role="menuitem" data-wb-open-app="vscode">在 VS Code 中打开</button>' : ''}${this.availableExternalApps.includes('cursor') ? '<button class="wb-open-menu-item" type="button" role="menuitem" data-wb-open-app="cursor">在 Cursor 中打开</button>' : ''}</div></span>`
      : '';
    const closeBtn = `<button class="wb-icon-btn" type="button" data-file-close aria-label="关闭文件" title="关闭当前标签页">${WB_ICONS.close}</button>`;

    const lines = ref.line ? `第 ${ref.line}${ref.endLine ? `–${ref.endLine}` : ''} 行` : '';
    const snapshotTag = unloaded ? '来自已释放工作区的只读快照' : '';
    const meta = result && result.kind !== 'directory' ? [fileSizeLabel(result.size), lines, result.kind === 'text' && result.truncated ? '文件较大，仅显示前 1 MB' : '', snapshotTag].filter(Boolean).join(' · ')
      : result?.kind === 'directory' ? [`${result.entries.length} 项${result.truncated ? '（只列出前 1000 项）' : ''}`, snapshotTag].filter(Boolean).join(' · ') : '';
    const statusNote = [state.saveError, state.note, state.diffNote].filter(Boolean).join(' · ');

    const readOnlyBanner = useEditor && !editable && readOnlyReason
      ? `<div class="wb-status-bar is-readonly" data-wb-readonly-bar role="status"><span>${esc(readOnlyReason)}</span></div>`
      : '';
    const conflictBanner = useEditor && state.conflict
      ? `<div class="wb-status-bar is-conflict" data-wb-conflict-bar role="alert"><span>文件已被 Agent 或外部更新，当前草稿尚未覆盖磁盘</span><span class="wb-status-bar-actions"><button type="button" class="btn-line wb-bar-btn" data-wb-conflict-diff>${state.conflictViewingDiff ? '隐藏差异' : '查看差异'}</button><button type="button" class="btn-line wb-bar-btn" data-wb-conflict-reload>加载最新</button><button type="button" class="btn-ink wb-bar-btn" data-wb-conflict-overwrite${state.saving || !editable ? ' disabled' : ''}>覆盖保存</button></span></div>`
      : '';
    const externalBanner = useEditor && !state.conflict && state.externalUpdatePending
      ? `<div class="wb-status-bar is-external" data-wb-external-bar role="status"><span>Agent 已更新磁盘上的此文件（保留了你的本地草稿）</span><span class="wb-status-bar-actions"><button type="button" class="btn-line wb-bar-btn" data-wb-reload-external>加载最新</button></span></div>`
      : '';

    const chromeKey = JSON.stringify([
      state.id, result?.path ?? ref.path, result?.kind ?? '',
      result?.kind === 'directory' ? result.entries.length : result?.size ?? 0,
      result?.kind === 'text' ? Boolean(result.truncated) : false,
      ref.line ?? 0, ref.endLine ?? 0,
      state.rendered, state.diffMode, Boolean(state.diffLoading),
      Boolean(state.dirty), Boolean(state.saving), this.wbAutoSave,
      editable, readOnlyReason ?? '',
      Boolean(state.conflict), Boolean(state.conflictViewingDiff), Boolean(state.externalUpdatePending),
      state.saveError ?? '', state.note ?? '', state.diffNote ?? '',
      canOpenNative, this.wbOpenMenuOpen, this.availableExternalApps, unloaded, isGitRepo,
    ]);
    if (chromeEl.dataset.chromeKey !== chromeKey) {
      chromeEl.dataset.chromeKey = chromeKey;
      chromeEl.innerHTML = `<div class="wb-crumb-row">${title}<span class="wb-crumb-right">${meta ? `<span class="wb-crumb-meta n">${esc(meta)}</span>` : ''}${closeBtn}</span></div><div class="wb-file-toolbar"><span class="session-file-actions">${toggleMd}${saveControls}${diffToggle}${diffModeSeg}<span class="wb-actions-spacer"></span>${findBtn}${openMenu}</span></div>${statusNote ? `<p class="setup-note wb-meta-line" role="status">${esc(statusNote)}</p>` : ''}${readOnlyBanner}${conflictBanner}${externalBanner}`;
    }

    if (useEditor && result?.kind === 'text') {
      staticEl.hidden = true;
      if (staticEl.innerHTML) { staticEl.innerHTML = ''; delete staticEl.dataset.staticKey; }
      hostEl.hidden = false;
      const dark = this.isDarkTheme();
      const hostKey = `${state.workItemId}:${state.stageId}:${state.attempt}:${state.id}:${result.path}`;
      const docToShow = state.draftContent ?? result.content;
      const showingConflictDiff = Boolean(state.conflict && state.conflictViewingDiff);
      const effectiveDiffMode: WorkbenchDiffViewMode = showingConflictDiff ? 'split' : state.diffMode;
      const effectiveOriginal = showingConflictDiff
        ? state.conflict!.currentContent
        : (state.diffMode !== 'none' ? state.originalContent : undefined);
      const mountOptions = {
        doc: docToShow,
        path: result.path,
        readOnly: !editable,
        lineWrap: true,
        targetLine: ref.line,
        targetEndLine: ref.endLine,
        flashLines: state.flashChangedLines,
        originalDoc: effectiveOriginal,
        diffMode: effectiveDiffMode,
        dark,
        onChange: (nextDoc: string, metaInfo: { canUndo: boolean; canRedo: boolean }) => this.onFileEditorChange(state.id, nextDoc, metaInfo),
        onSave: () => { void this.saveFileTab(state.id); },
        onSelectLines: (range: WorkbenchLineRange | null) => this.onFileEditorSelectLines(state.id, range),
      };
      const editorRenderKey = JSON.stringify([
        hostKey,
        editable,
        ref.line ?? 0,
        ref.endLine ?? 0,
        effectiveDiffMode,
        effectiveOriginal?.length ?? -1,
        (state.flashChangedLines ?? []).join(','),
        dark,
      ]);
      if (this.editorHost && this.editorHostKey === hostKey) {
        const docDiverged = this.editorHost.getDoc() !== docToShow;
        if (docDiverged || hostEl.dataset.editorRenderKey !== editorRenderKey) {
          hostEl.dataset.editorRenderKey = editorRenderKey;
          this.editorHost.update(mountOptions);
        }
      } else {
        this.destroyEditorHost();
        this.editorHostKey = hostKey;
        hostEl.dataset.editorRenderKey = editorRenderKey;
        this.editorHost = this.editorHostFactory.create(hostEl, mountOptions);
      }
      this.syncFileEditorOverlay(state);
      return;
    }

    this.destroyEditorHost();
    hostEl.hidden = true;
    delete hostEl.dataset.editorRenderKey;
    staticEl.hidden = false;
    this.syncFileEditorOverlay(state);

    let body: string;
    if (state.error) body = `<p class="setup-note wb-static-note">${esc(state.error)}</p>`;
    else if (!result) body = '<p class="setup-note wb-static-note">正在读取…</p>';
    else if (result.kind === 'directory') {
      const parent = result.path === '.' ? '' : `<li><button class="btn-ghost" type="button" data-file-open-path="${esc(resolveRelativePath(result.path, '..'))}"><code>..</code></button></li>`;
      body = `<ul class="session-file-entries">${parent}${result.entries.map(entry => `<li><button class="btn-ghost" type="button" data-file-open-path="${esc(resolveRelativePath(result.path, entry.name))}"${entry.type === 'other' ? ' disabled' : ''}><code>${esc(entry.name)}${entry.type === 'directory' ? '/' : ''}</code>${entry.size !== undefined ? `<span>${fileSizeLabel(entry.size)}</span>` : ''}</button></li>`).join('') || '<li class="setup-note">空目录</li>'}</ul>`;
    } else if (result.kind === 'image') {
      body = `<div class="session-file-image-view"><button class="btn-ghost" type="button" data-file-image-zoom="${esc(result.path)}" aria-label="放大查看"><img data-file-image="${esc(result.path)}" alt="${esc(result.path)}"></button></div>`;
    } else if (result.kind === 'binary') {
      body = `<p class="setup-note wb-static-note">二进制文件，Armil 里不能预览${canOpenNative ? '；可在 Finder 中显示或用默认应用打开' : ''}。</p>`;
    } else {
      body = `<div class="session-markdown session-file-markdown">${sessionMarkdown(result.content, result.path.includes('/') ? result.path.slice(0, result.path.lastIndexOf('/')) : '.')}</div>`;
    }

    const staticKey = JSON.stringify([state.id, state.error ?? '', result?.kind ?? 'loading', result?.path ?? ref.path, state.rendered, result?.kind === 'directory' ? result.entries.length : result?.kind === 'text' ? result.content.length : 0, canOpenNative]);
    if (staticEl.dataset.staticKey !== staticKey) {
      staticEl.dataset.staticKey = staticKey;
      staticEl.innerHTML = body;
    }
    this.hydrateFileImages(staticEl);
  }

  private closeDelegationWorkbench(): boolean {
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind !== 'delegation' && active?.kind !== 'collab_timeline') return false;
    this.forceCloseTab(active.id);
    return true;
  }

  /** 关闭当前激活的文件 Tab；当前不是文件 Tab 时返回 false（Esc 再去关改动视图） */
  private closeFile(): boolean {
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind !== 'file') {
      this.file = undefined;
      return false;
    }
    if (isFileTabDirty(active)) {
      this.openWorkbenchUnsavedConfirm('close-tab', [active], active.id);
      return true;
    }
    this.forceCloseTab(active.id);
    return true;
  }

  private async toggleFileDiffMode(): Promise<void> {
    const item = this.current;
    const active = activeWorkbenchTab(this.workbench);
    if (!item || active?.kind !== 'file' || active.result?.kind !== 'text') return;
    if (active.diffMode !== 'none') {
      this.updateActiveFileTab(tab => ({ ...tab, diffMode: 'none', diffNote: undefined }));
      return;
    }
    if (active.originalContent !== undefined) {
      this.updateActiveFileTab(tab => ({ ...tab, diffMode: 'unified', diffNote: undefined }));
      return;
    }
    const request = ++this.fileDiffRequest;
    const targetPath = active.result.path;
    const targetContent = active.result.content;
    const tabId = active.id;
    this.updateActiveFileTab(tab => ({ ...tab, diffLoading: true, diffNote: undefined }));
    try {
      const response = await this.client.sessionDiffs(item.stage.id, item.stage.attempts, undefined, targetPath);
      if (request !== this.fileDiffRequest || this.current?.workItem.id !== item.workItem.id) return;
      const cur = response.current;
      const matched = cur && cur.selectedFile === targetPath && cur.files.some(f => f.path === targetPath);
      const original = matched ? reconstructOriginalFromPatch(targetContent, cur.patch) : undefined;
      this.workbench = {
        ...this.workbench,
        tabs: this.workbench.tabs.map(tab => {
          if (tab.kind !== 'file' || tab.id !== tabId) return tab;
          if (original !== undefined) {
            return { ...tab, diffLoading: false, diffMode: 'unified', originalContent: original, diffPatch: cur!.patch, diffNote: undefined };
          }
          const diffNote = matched
            ? '该文件改动较大或基线已变化，请切到「改动」视图查看完整 diff。'
            : (response.reason ?? '该文件相对本会话起点暂无改动。');
          return { ...tab, diffLoading: false, diffMode: 'none', diffNote };
        }),
      };
      this.renderWorkbench();
    } catch (error) {
      if (request !== this.fileDiffRequest || this.current?.workItem.id !== item.workItem.id) return;
      this.workbench = {
        ...this.workbench,
        tabs: this.workbench.tabs.map(tab => tab.kind === 'file' && tab.id === tabId
          ? { ...tab, diffLoading: false, diffMode: 'none', diffNote: `读取改动失败：${(error as Error).message}` }
          : tab),
      };
      this.renderWorkbench();
    }
  }

  private setFileDiffMode(mode: WorkbenchDiffViewMode): void {
    const active = activeWorkbenchTab(this.workbench);
    if (active?.kind !== 'file' || active.originalContent === undefined) return;
    this.updateActiveFileTab(tab => ({ ...tab, diffMode: mode }));
  }

  /** 在 Finder 中显示，或用默认应用 / VS Code / Cursor 打开（可执行文件由 Rust 降级为在 Finder 中显示） */
  private async openFileWithApp(app: ExternalFileApp): Promise<void> {
    const active = activeWorkbenchTab(this.workbench);
    const worktree = this.current?.session.worktree;
    this.wbOpenMenuOpen = false;
    if (active?.kind !== 'file' || !active.result || !worktree) {
      this.renderFile();
      return;
    }
    const tabId = active.id;
    const targetPath = active.result.path;
    let note: string;
    try {
      const outcome = (app === 'finder' || app === 'default')
        ? await this.opener.path(worktree, targetPath, app === 'finder')
        : this.opener.openWithApp
          ? await this.opener.openWithApp(worktree, targetPath, app)
          : await this.opener.path(worktree, targetPath, false);
      note = outcome === 'revealed' && app !== 'finder' ? '这个文件可能会被执行，已改为在 Finder 中显示。' : '';
    } catch (error) {
      note = `打开失败：${(error as Error).message ?? error}`;
    }
    const currentTab = this.workbench.tabs.find(tab => tab.kind === 'file' && tab.id === tabId);
    if (!currentTab) return;
    this.workbench = {
      ...this.workbench,
      tabs: this.workbench.tabs.map(tab => {
        if (tab.kind !== 'file' || tab.id !== tabId) return tab;
        const next: WorkbenchFileTab = { ...tab };
        if (note) next.note = note;
        else delete next.note;
        return next;
      }),
    };
    this.renderWorkbench();
  }

  /** worktree 里一张图片的 blob: 预览地址（LRU 限容并释放旧 URL） */
  private fileImage(path: string): Promise<string> {
    const item = this.current!;
    const key = `${item.stage.id}:${item.stage.attempts}:${path}`;
    const existing = this.fileImages.get(key);
    if (existing) {
      this.fileImages.delete(key);
      this.fileImages.set(key, existing);
      return existing;
    }
    const preview = this.client.sessionFileBlob(item.stage.id, item.stage.attempts, path).then(blob => URL.createObjectURL(blob));
    preview.catch(() => {
      if (this.fileImages.get(key) === preview) this.fileImages.delete(key);
    });
    this.fileImages.set(key, preview);
    while (this.fileImages.size > 32) {
      const oldestKey = this.fileImages.keys().next().value;
      if (oldestKey === undefined || oldestKey === key) break;
      const oldest = this.fileImages.get(oldestKey);
      this.fileImages.delete(oldestKey);
      if (oldest) void oldest.then(url => URL.revokeObjectURL(url), () => undefined);
    }
    return preview;
  }
  private openFileImage(path: string): void {
    if (!this.current) return;
    this.showImage(this.fileImage(path), path, '图片读取失败');
  }
  /** 给回复与文件查看框里 worktree 的图片填上预览；会话有新一轮时先释放旧预览（Agent 可能重新生成了图片） */
  private hydrateFileImages(root: ParentNode): void {
    const item = this.current;
    if (!item) return;
    const latestNum = item.session.history?.totalRounds ?? item.session.rounds.at(-1)?.number ?? item.session.rounds.length;
    const epoch = `${item.stage.id}:${item.stage.attempts}:${latestNum}:${item.session.rounds.at(-1)?.state ?? ''}`;
    if (epoch !== this.fileImageEpoch) {
      for (const preview of this.fileImages.values()) void preview.then(url => URL.revokeObjectURL(url), () => undefined);
      this.fileImages.clear(); this.failedFileImages.clear(); this.fileImageEpoch = epoch;
    }
    const replaceWithViewedFallback = (image: HTMLImageElement, filePath: string) => {
      const doc = image.ownerDocument;
      const thumb = image.closest<HTMLElement>('.session-viewed-thumb');
      const fallback = doc.createElement('a');
      fallback.className = 'session-viewed-fallback session-file-link';
      fallback.setAttribute('href', '#');
      fallback.dataset.linkKind = 'file';
      fallback.dataset.filePath = filePath;
      fallback.title = `在 Armil 里查看 ${filePath}`;
      fallback.innerHTML = `<span class="session-flow-icon" aria-hidden="true">${FLOW_ICONS.read}</span><span>${esc(filePath)}</span>`;
      (thumb ?? image).replaceWith(fallback);
    };
    for (const image of root.querySelectorAll<HTMLImageElement>('img[data-file-image]:not([src])')) {
      const filePath = image.dataset.fileImage!;
      const cacheKey = `${item.stage.id}:${item.stage.attempts}:${filePath}`;
      if (this.failedFileImages.has(cacheKey)) {
        if (image.dataset.viewedFallback === 'true') replaceWithViewedFallback(image, filePath);
        else image.replaceWith(Object.assign(image.ownerDocument.createElement('span'), { textContent: '图片读取失败', className: 'setup-note' }));
        continue;
      }
      void this.fileImage(filePath).then(url => {
        if (this.lifetime.signal.aborted || !image.isConnected) return;
        image.src = url;
      }, error => {
        if (this.lifetime.signal.aborted) return;
        this.failedFileImages.add(cacheKey);
        if (!image.isConnected) return;
        if (image.dataset.viewedFallback === 'true') {
          replaceWithViewedFallback(image, filePath);
          return;
        }
        image.replaceWith(Object.assign(image.ownerDocument.createElement('span'), { textContent: `图片读取失败：${(error as Error).message}`, className: 'setup-note' }));
      });
    }
  }

  /** 读回忽略过的系统事件；没有记录、数据损坏或浏览器存储不可用时为空 */
  private static loadDismissedSystemEvents(): Set<string> {
    const parsed = loadPreference<unknown>('dismissedSystemEvents', []);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  }
  /** 只保留最近 200 条，存储不可用时放弃（只影响下次是否还显示这些提示） */
  private saveDismissedSystemEvents(): void {
    savePreference('dismissedSystemEvents', [...this.dismissedSystemEvents].slice(-200));
  }
  private dismissedEventsFor(workItemId: string): ReadonlySet<string> {
    const prefix = `${workItemId}:`;
    const result = new Set<string>();
    for (const entry of this.dismissedSystemEvents) {
      if (entry.startsWith(prefix)) result.add(entry.slice(prefix.length));
    }
    return result;
  }
  private dismissSystemEvent(workItemId: string, eventId: string): void {
    const entry = `${workItemId}:${eventId}`;
    this.dismissedSystemEvents.delete(entry);
    this.dismissedSystemEvents.add(entry);
    while (this.dismissedSystemEvents.size > 200) {
      const oldest = this.dismissedSystemEvents.values().next().value;
      if (oldest === undefined) break;
      this.dismissedSystemEvents.delete(oldest);
    }
    this.saveDismissedSystemEvents();
    this.logKey = '';
    this.render();
  }
  /**
   * 复制代码块的原文（不含语言名与按钮）；按钮短暂换成「已复制」/「复制失败」，1.6 秒后复原。
   * 剪贴板只在用户点击时写入（WKWebView 要求用户手势）。
   */
  private async copyCodeBlock(button: HTMLButtonElement): Promise<void> {
    const block = button.closest('.session-code');
    const text = block?.querySelector('pre')?.textContent ?? '';
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch { /* 剪贴板不可用或被拒绝：按复制失败提示 */ }
    if (this.lifetime.signal.aborted || !button.isConnected) return;
    const label = button.querySelector('.session-code-copy-label');
    const icon = button.querySelector('.reicon-box');
    button.dataset.copied = copied ? 'true' : 'false';
    button.setAttribute('aria-label', copied ? '已复制代码' : '复制失败');
    if (label) label.textContent = copied ? '已复制' : '复制失败';
    if (icon && copied) icon.innerHTML = CODE_BLOCK_ICONS.check;
    clearTimeout(this.codeCopyTimers.get(button));
    this.codeCopyTimers.set(button, setTimeout(() => {
      this.codeCopyTimers.delete(button);
      if (!button.isConnected) return;
      delete button.dataset.copied;
      button.setAttribute('aria-label', '复制代码');
      if (label) label.textContent = '复制';
      if (icon) icon.innerHTML = CODE_BLOCK_ICONS.copy;
    }, 1600));
  }
  /** 当前会话日志元素对应的滚动保持器；会话外壳重建、日志换了新元素时换一个新的 */
  private scrollKeeper(log: HTMLElement): SessionLogScroll {
    if (this.sessionScroll?.log !== log) {
      this.sessionScroll?.dispose();
      this.sessionScroll = new SessionLogScroll(log);
    }
    return this.sessionScroll;
  }
  private syncScrollBottomButton(log: HTMLElement, knownAtBottom?: boolean): void {
    const refs = this.getSessionRefs();
    const btn = (refs?.log === log ? refs.scrollBottomBtn : null)
      ?? (log.nextElementSibling?.hasAttribute('data-session-scroll-bottom') ? log.nextElementSibling as HTMLButtonElement : null)
      ?? this.root.querySelector<HTMLButtonElement>('[data-session-scroll-bottom]');
    if (!btn) return;
    if (knownAtBottom === true) {
      btn.hidden = true;
      return;
    }
    const distance = log.scrollHeight - log.clientHeight - log.scrollTop;
    btn.hidden = distance < 140;
  }
  /** 带鉴权取回普通文件附件并触发下载；已被清理时内联标示 */
  private async downloadAttachment(id: string, name: string, button: HTMLButtonElement): Promise<void> {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const blob = await this.client.attachmentBlob(id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = name; link.hidden = true;
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      button.disabled = false;
    } catch {
      button.classList.add('is-missing');
      const size = button.querySelector('.n');
      if (size) size.textContent = '已清理';
    }
  }
  private openPalette(): void {
    const dialog = this.root.querySelector<HTMLDialogElement>('[data-session-palette]')!;
    const input = dialog.querySelector<HTMLInputElement>('input')!; input.value = ''; this.paletteResults(''); dialog.showModal(); input.focus();
  }
  private paletteResults(query: string): void {
    const needle = query.toLowerCase();
    this.root.querySelector<HTMLElement>('[data-session-results]')!.innerHTML = (this.data?.items ?? []).filter(item => sessionMatchesQuery(item, this.sessionAgentName(item), needle, this.sessionProjectName(item))).map(item => {
      const projectName = this.sessionProjectName(item);
      return `<button class="palette-item" data-jump-session="${esc(item.workItem.id)}"><span class="n">#${callsign(item.workItem.id)}</span> ${esc(item.workItem.title)}${projectName ? `<span class="palette-item-project">${esc(projectName)}</span>` : ''}${isArchivedSession(item) ? '<span class="palette-item-project">已归档</span>' : ''}</button>`;
    }).join('') || '<p class="setup-note">没有匹配的会话</p>';
  }

  private syncContextTargetHighlight(): void {
    const targetId = this.contextMenu?.workItemId;
    const nav = this.getShellRefs()?.nav;
    const scope: ParentNode = nav ?? this.root;
    const sel = nav ? '[data-session]' : '[data-cockpit-nav] [data-session]';
    for (const button of scope.querySelectorAll<HTMLElement>(sel)) {
      button.classList.toggle('is-context-target', Boolean(targetId && button.dataset.session === targetId));
    }
  }

  private closeContextMenu(): void {
    if (!this.contextMenu) return;
    this.contextMenu = null;
    this.contextMenuKey = '';
    const shell = this.getShellRefs();
    const menu = shell ? shell.contextMenu : this.root.querySelector<HTMLElement>('[data-session-context-menu]');
    if (menu) { menu.hidden = true; menu.innerHTML = ''; }
    this.syncContextTargetHighlight();
  }

  private syncProjectMenuToggleHighlight(): void {
    const activeProjectId = this.projectMenu?.projectId ?? '';
    if (activeProjectId === this.lastProjectMenuHighlight) return;
    this.lastProjectMenuHighlight = activeProjectId;
    const scope: ParentNode = this.getShellRefs()?.nav ?? this.root;
    for (const btn of scope.querySelectorAll<HTMLElement>('[data-project-menu-toggle]')) {
      const open = Boolean(activeProjectId && btn.dataset.projectMenuToggle === activeProjectId);
      btn.classList.toggle('is-open', open);
      btn.closest('.cockpit-project-row')?.classList.toggle('is-menu-open', open);
    }
  }

  private closeProjectMenu(): void {
    if (!this.projectMenu) return;
    this.projectMenu = null;
    this.projectMenuKey = '';
    const shell = this.getShellRefs();
    const menu = shell ? shell.projectMenu : this.root.querySelector<HTMLElement>('[data-project-menu]');
    if (menu) { menu.hidden = true; menu.innerHTML = ''; }
    this.syncProjectMenuToggleHighlight();
  }

  private renderProjectMenu(): void {
    const shell = this.getShellRefs();
    const menu = shell ? shell.projectMenu : this.root.querySelector<HTMLElement>('[data-project-menu]');
    if (!menu) return;
    if (!this.projectMenu) {
      if (!menu.hidden) { menu.hidden = true; menu.innerHTML = ''; this.projectMenuKey = ''; }
      this.syncProjectMenuToggleHighlight();
      return;
    }
    this.syncProjectMenuToggleHighlight();
    const { projectId, projectName, x, y } = this.projectMenu;
    const disabled = !this.online || this.busy ? ' disabled' : '';
    const project = cockpitProjects(this.data).find(candidate => candidate.id === projectId);
    const legacyCount = project?.legacyCleanupCount ?? 0;
    const missing = project?.pathExists === false;
    const native = this.canOpenProjectNatively();
    const nextKey = JSON.stringify([projectId, projectName, legacyCount, missing, native, x, y, this.online, this.busy]);
    if (this.projectMenuKey === nextKey && !menu.hidden) return;
    this.projectMenuKey = nextKey;
    const countTag = legacyCount > 0 ? `<span class="cockpit-project-legacy-badge">${legacyCount}</span>` : '';
    const row = (action: string, label: string, extra = '', off = false, tone = '') =>
      `<button type="button" class="cockpit-menu-row cockpit-context-item${tone}" role="menuitem" data-project-menu-action="${action}"${disabled || (off ? ' disabled' : '')}><span>${label}</span>${extra}</button>`;
    // 目录不在了：「重新定位文件夹…」置顶，依赖目录的操作停用
    const relocate = row('relocate', '重新定位文件夹…');
    menu.innerHTML = [
      missing ? relocate : '',
      row('new-session', '在此项目新建会话', '', missing),
      missing ? '' : relocate,
      native ? row('reveal', '在 Finder 中显示', '', missing) : '',
      native ? row('terminal', '在终端中打开', '', missing) : '',
      row('rename', '重命名…'),
      row('settings', '项目设置…'),
      row('cleanup-worktrees', '清理本项目 Worktree 与遗留分支…', countTag),
      '<div class="cockpit-context-sep" role="separator"></div>',
      row('remove', '从列表移除', '', false, ' is-danger'),
    ].join('');
    menu.hidden = false;
    applyFixedViewportCoords(menu, { left: x, top: y });
    if (typeof window !== 'undefined') {
      const rect = menu.getBoundingClientRect();
      const pad = 8;
      const width = rect.width || 228;
      const height = rect.height || 80;
      const maxX = Math.max(pad, window.innerWidth - width - pad);
      const maxY = Math.max(pad, window.innerHeight - height - pad);
      applyFixedViewportCoords(menu, {
        left: Math.max(pad, Math.min(x, maxX)),
        top: Math.max(pad, Math.min(y, maxY)),
      });
    }
  }

  /** 侧栏项目区的提示：写一行、几秒后自动消失（错误留得久一些） */
  private showProjectNotice(text: string, tone: 'info' | 'error' = 'info'): void {
    clearTimeout(this.projectNoticeTimer);
    this.projectNotice = { text, tone };
    this.projectNoticeTimer = setTimeout(() => { this.projectNotice = undefined; this.render(); }, tone === 'error' ? 10_000 : 6_000);
    this.render();
  }

  /** 展开并短暂高亮一个项目（刚加入或已在列表中） */
  private revealProject(projectId: string): void {
    if (this.collapsedProjects.delete(projectId)) this.saveCollapsedProjects();
    this.flashProjectId = projectId;
    setTimeout(() => {
      if (this.flashProjectId !== projectId) return;
      this.flashProjectId = undefined;
      this.render();
    }, 1_600);
    this.render();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => [...this.root.querySelectorAll<HTMLElement>('[data-project-group]')].find(el => el.dataset.projectGroup === projectId)?.scrollIntoView?.({ block: 'nearest' }));
    }
  }

  /** 用核心返回的最新项目列表替换本地快照（写操作后立即可见，不等下一次轮询） */
  private applyProjectList(projects: CockpitProject[]): void {
    if (!this.data) return;
    const defaultId = this.data.defaultProjectId;
    const project = (defaultId && projects.find(candidate => candidate.id === defaultId)) || this.data.project;
    this.data = { ...this.data, projects, ...(project ? { project } : {}) };
  }

  /** 同机核心且在偃师 App 里：可以直接用 macOS 原生文件夹选择器；否则用路径输入弹层 */
  private canPickNativeFolders(): boolean {
    return this.opener.canOpenPaths && typeof this.opener.pickFolders === 'function' && isLoopbackCoreUrl(this.client.baseUrl);
  }

  /** 侧栏「+」/ ⇧⌘O：同机直接弹原生选择器（可多选），远端核心或浏览器调试时弹路径输入框 */
  private async addProjects(): Promise<void> {
    if (this.addingProjects || this.busy || !this.online || !this.data?.available) return;
    this.projectPopoverOpen = false;
    this.closeProjectMenu();
    if (!this.canPickNativeFolders()) { this.openProjectAddPathDialog(); return; }
    this.addingProjects = true;
    this.render();
    let paths: string[];
    try {
      paths = await this.opener.pickFolders!({ multiple: true });
    } catch (error) {
      this.addingProjects = false;
      this.showProjectNotice(`没有打开文件夹选择器：${(error as Error).message}`, 'error');
      return;
    }
    this.addingProjects = false;
    if (!paths.length || this.lifetime.signal.aborted) { this.render(); return; }
    const result = await this.submitProjectPaths(paths);
    if (result.error) this.showProjectNotice(`没有添加：${result.error}`, 'error');
  }

  /**
   * 把路径交给核心添加，并按结果联动侧栏与新建页：新加 / 恢复的第一个成为新建会话的项目，
   * 已在列表中的展开高亮，被拒绝的写进提示。
   * @returns 核心直接拒绝（单个无效路径返回 400 等）时的原因；否则逐项结论
   */
  private async submitProjectPaths(paths: string[]): Promise<{ error?: string; outcome?: ReturnType<typeof summarizeProjectAdd> }> {
    if (this.busy || !this.online) return { error: '核心未连接' };
    this.busy = true;
    this.addingProjects = true;
    this.render();
    try {
      const response = await this.client.addCockpitProjects(paths);
      this.applyProjectList(response.projects);
      const outcome = summarizeProjectAdd(response.results);
      this.busy = false;
      this.addingProjects = false;
      if (outcome.focusProjectId) {
        if (this.confirmDialog?.kind === 'project-add-path') this.closeConfirmDialog();
        this.newSessionIn(outcome.focusProjectId);
        this.revealProject(outcome.focusProjectId);
      } else if (outcome.existingProjectId) {
        if (this.confirmDialog?.kind === 'project-add-path') this.closeConfirmDialog();
        this.revealProject(outcome.existingProjectId);
      }
      if (outcome.notice && (outcome.focusProjectId || outcome.existingProjectId || this.confirmDialog?.kind !== 'project-add-path')) {
        this.showProjectNotice(outcome.notice.text, outcome.notice.tone);
      }
      return { outcome };
    } catch (error) {
      return { error: (error as Error).message };
    } finally {
      this.busy = false;
      this.addingProjects = false;
      void this.refresh();
      this.render();
    }
  }

  /** 远端核心 / 浏览器调试：路径输入弹层（核心那台机器上的路径），输入时预检目录与 Git 概要 */
  private openProjectAddPathDialog(relocate?: { projectId: string; projectName: string }): void {
    this.closeProjectMenu();
    this.confirmDialog = { kind: 'project-add-path', path: '', inspecting: false, ...(relocate ? { relocate } : {}) };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    this.root.querySelector<HTMLInputElement>('[data-project-path-input]')?.focus();
  }

  /** 路径草稿变了：防抖后预检；只认最后一次请求的结果 */
  private scheduleProjectInspect(): void {
    const dlg = this.confirmDialog;
    if (dlg?.kind !== 'project-add-path') return;
    clearTimeout(this.projectInspectTimer);
    const seq = ++this.projectInspectSeq;
    const path = dlg.path.trim();
    dlg.result = undefined;
    dlg.error = undefined;
    dlg.inspecting = Boolean(path);
    this.syncProjectAddPathControls();
    if (!path) return;
    this.projectInspectTimer = setTimeout(() => {
      void this.client.inspectCockpitProjectPath(path, this.lifetime.signal).then(result => {
        if (seq !== this.projectInspectSeq || this.confirmDialog?.kind !== 'project-add-path') return;
        this.confirmDialog.inspecting = false;
        this.confirmDialog.result = result;
        this.syncProjectAddPathControls();
      }, error => {
        if (seq !== this.projectInspectSeq || this.confirmDialog?.kind !== 'project-add-path' || this.lifetime.signal.aborted) return;
        this.confirmDialog.inspecting = false;
        this.confirmDialog.error = (error as Error).message;
        this.syncProjectAddPathControls();
      });
    }, 250);
  }

  /** 只更新路径弹层的预览、错误与按钮，不重建输入框（保住光标与输入法状态） */
  private syncProjectAddPathControls(): void {
    const dlg = this.confirmDialog;
    if (dlg?.kind !== 'project-add-path') return;
    const dialog = this.root.querySelector<HTMLElement>('[data-session-confirm]');
    if (!dialog) return;
    const preview = dialog.querySelector<HTMLElement>('[data-project-path-preview]');
    const errorEl = dialog.querySelector<HTMLElement>('[data-project-path-error]');
    const submit = dialog.querySelector<HTMLButtonElement>('[data-project-path-submit]');
    const result = dlg.result;
    const rejected = result?.rejectedReason ?? undefined;
    if (preview) {
      let html = '';
      if (dlg.inspecting) html = '<span class="cockpit-path-preview-muted">正在检查…</span>';
      else if (result && !rejected) {
        const git = result.git;
        const gitText = git?.isGitRepo
          ? [git.currentBranch ? `分支 ${git.currentBranch}` : 'Git 仓库', git.remoteLabel, git.relativeSubdir ? `仓库子目录 ${git.relativeSubdir}` : ''].filter(Boolean).join(' · ')
          : '非 Git 目录 · 只能在本地目录运行';
        const state = dlg.relocate
          ? (result.alreadyAdded && result.existingProjectId !== dlg.relocate.projectId ? '这个文件夹已是另一个项目' : '')
          : result.alreadyAdded ? '已在列表中' : result.hiddenProjectId ? '曾经添加过，加入后恢复历史会话' : '';
        html = `<span class="cockpit-path-preview-name">${esc(result.suggestedName ?? '')}</span><span class="cockpit-path-preview-muted">${esc(gitText)}</span>${state ? `<span class="cockpit-path-preview-muted" data-project-path-state>${esc(state)}</span>` : ''}${result.resolvedPath ? `<code class="cockpit-path-preview-path">${esc(result.resolvedPath)}</code>` : ''}`;
      }
      preview.innerHTML = html;
      preview.hidden = !html;
    }
    const message = dlg.error ?? rejected ?? '';
    if (errorEl) { errorEl.textContent = message; errorEl.hidden = !message; }
    const input = dialog.querySelector<HTMLInputElement>('[data-project-path-input]');
    if (input) input.disabled = !this.online || this.busy;
    const cancel = dialog.querySelector<HTMLButtonElement>('[data-confirm-cancel]');
    if (cancel) cancel.disabled = this.busy;
    if (submit) {
      submit.disabled = !this.online || this.busy || !dlg.path.trim() || Boolean(rejected && !dlg.inspecting);
      submit.textContent = dlg.relocate ? '重新定位' : result?.alreadyAdded && !dlg.inspecting ? '定位到该项目' : '添加';
    }
  }

  private async submitProjectAddPath(): Promise<void> {
    const dlg = this.confirmDialog;
    if (dlg?.kind !== 'project-add-path' || this.busy) return;
    const path = dlg.path.trim();
    if (!path) return;
    clearTimeout(this.projectInspectTimer);
    this.projectInspectSeq++;
    dlg.inspecting = false;
    if (dlg.relocate) {
      const { projectId, projectName } = dlg.relocate;
      const error = await this.patchProject(projectId, { workspaceDir: path });
      if (this.confirmDialog?.kind !== 'project-add-path') return;
      if (error) { this.confirmDialog.error = error; this.syncProjectAddPathControls(); return; }
      this.closeConfirmDialog();
      this.revealProject(projectId);
      this.showProjectNotice(`「${projectName}」已指向 ${path}，原有会话保留`);
      return;
    }
    const result = await this.submitProjectPaths([path]);
    if (this.confirmDialog?.kind !== 'project-add-path') return;
    const rejected = result.outcome && !result.outcome.focusProjectId && !result.outcome.existingProjectId ? result.outcome.notice?.text : undefined;
    this.confirmDialog.error = result.error ?? rejected ?? '目录没有加入';
    this.syncProjectAddPathControls();
  }

  /** 能在本机打开项目目录（Finder / 终端）：偃师 App 里、同机核心且外壳提供了这些命令 */
  private canOpenProjectNatively(): boolean {
    return this.opener.canOpenPaths && isLoopbackCoreUrl(this.client.baseUrl)
      && typeof this.opener.openProjectInFinder === 'function' && typeof this.opener.openProjectInTerminal === 'function';
  }

  /** 项目 ⋯ 菜单里除「新建会话」「清理」以外的动作 */
  private runProjectMenuAction(action: 'relocate' | 'reveal' | 'terminal' | 'rename' | 'settings' | 'remove', projectId: string, projectName: string): void {
    const project = cockpitProjects(this.data).find(candidate => candidate.id === projectId);
    if (!project || !this.online || this.busy) return;
    if (action === 'reveal' || action === 'terminal') {
      if (!project.workspaceDir || project.pathExists === false) return;
      const open = action === 'reveal' ? this.opener.openProjectInFinder : this.opener.openProjectInTerminal;
      void open?.call(this.opener, project.workspaceDir).catch(error => {
        this.showProjectNotice(`${action === 'reveal' ? '没有在 Finder 中打开' : '没有在终端中打开'}：${(error as Error).message}`, 'error');
      });
      return;
    }
    if (action === 'relocate') { void this.relocateProject(projectId, projectName); return; }
    if (action === 'rename') {
      const defaultName = project.workspaceDir?.split(/[\\/]+/).filter(Boolean).at(-1) ?? project.id;
      this.confirmDialog = { kind: 'project-rename', projectId, name: project.customName ? project.name : '', defaultName };
    } else if (action === 'settings') {
      const policies: Record<CockpitEngineId, { mode: 'inherit' | 'pin' | 'allowlist'; allowedAccountIds: string[]; blockRelays: boolean }> = {
        'claude-code': { mode: 'inherit', allowedAccountIds: [], blockRelays: false },
        codex: { mode: 'inherit', allowedAccountIds: [], blockRelays: false },
        agy: { mode: 'inherit', allowedAccountIds: [], blockRelays: false },
      };
      for (const eng of ['claude-code', 'codex', 'agy'] as const) {
        const existing = project.accountPolicies?.[eng];
        if (existing) {
          policies[eng] = {
            mode: existing.mode,
            allowedAccountIds: [...(existing.allowedAccountIds ?? [])],
            blockRelays: Boolean(existing.blockRelays),
          };
        }
      }
      this.confirmDialog = {
        kind: 'project-settings',
        projectId,
        setupCommand: project.worktree?.setupCommand ?? '',
        cleanupCommand: project.worktree?.cleanupCommand ?? '',
        accountPolicies: policies,
        dirtyEngines: [],
      };
    } else {
      this.openProjectRemoveDialog(projectId, projectName);
      return;
    }
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    this.root.querySelector<HTMLInputElement>('[data-session-confirm] input')?.focus();
  }

  /** 重新定位文件夹：同机直接弹原生单选；远端核心或浏览器调试用路径输入弹层 */
  private async relocateProject(projectId: string, projectName: string): Promise<void> {
    if (!this.canPickNativeFolders()) { this.openProjectAddPathDialog({ projectId, projectName }); return; }
    let paths: string[];
    try {
      paths = await this.opener.pickFolders!({ multiple: false });
    } catch (error) {
      this.showProjectNotice(`没有打开文件夹选择器：${(error as Error).message}`, 'error');
      return;
    }
    if (!paths[0] || this.lifetime.signal.aborted) return;
    const error = await this.patchProject(projectId, { workspaceDir: paths[0] });
    if (error) this.showProjectNotice(`没有重新定位「${projectName}」：${error}`, 'error');
    else { this.revealProject(projectId); this.showProjectNotice(`「${projectName}」已指向 ${paths[0]}，原有会话保留`); }
  }

  /**
   * 热更新项目（别名 / Worktree 钩子 / 目录），成功后立即换上核心返回的项目列表。
   * @returns 失败原因；成功时 undefined
   */
  private async patchProject(projectId: string, patch: import('../cockpit.js').CockpitProjectPatch): Promise<string | undefined> {
    if (this.busy || !this.online) return '核心未连接';
    this.busy = true;
    this.render();
    try {
      const response = await this.client.updateCockpitProject(projectId, patch);
      this.applyProjectList(response.projects);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    } finally {
      this.busy = false;
      void this.refresh();
      this.render();
    }
  }

  private async submitProjectRename(): Promise<void> {
    const dlg = this.confirmDialog;
    if (dlg?.kind !== 'project-rename' || this.busy) return;
    const name = dlg.name.trim();
    const error = await this.patchProject(dlg.projectId, { name: name || null });
    if (this.confirmDialog?.kind !== 'project-rename') return;
    if (error) { this.confirmDialog.error = error; this.confirmDialogKey = ''; this.renderConfirmDialog(); return; }
    this.closeConfirmDialog();
    this.render();
  }

  private async submitProjectSettings(): Promise<void> {
    const dlg = this.confirmDialog;
    if (dlg?.kind !== 'project-settings' || this.busy) return;
    const setupCommand = dlg.setupCommand.trim();
    const cleanupCommand = dlg.cleanupCommand.trim();
    const patch: import('../cockpit.js').CockpitProjectPatch = {
      worktree: { setupCommand: setupCommand || null, cleanupCommand: cleanupCommand || null },
    };
    if (dlg.dirtyEngines.length) {
      const accountPolicies: NonNullable<import('../cockpit.js').CockpitProjectPatch['accountPolicies']> = {};
      for (const eng of dlg.dirtyEngines) {
        const p = dlg.accountPolicies[eng];
        if (!p) continue;
        accountPolicies[eng] = {
          mode: p.mode,
          allowedAccountIds: p.mode === 'inherit' ? [] : p.allowedAccountIds,
          blockRelays: p.blockRelays,
        };
      }
      patch.accountPolicies = accountPolicies;
    }
    const error = await this.patchProject(dlg.projectId, patch);
    if (this.confirmDialog?.kind !== 'project-settings') return;
    if (error) { this.confirmDialog.error = error; this.confirmDialogKey = ''; this.renderConfirmDialog(); return; }
    const name = cockpitProjects(this.data).find(project => project.id === dlg.projectId)?.name ?? dlg.projectId;
    this.closeConfirmDialog();
    this.showProjectNotice(`已保存「${name}」的项目设置，保存后立即生效`);
  }

  /** 从列表移除：先预检（运行中会话阻断、外部终端占用阻断、未合入 Worktree 需选择处理方式） */
  private openProjectRemoveDialog(projectId: string, projectName: string): void {
    this.confirmDialog = { kind: 'project-remove', projectId, projectName, loading: true, choice: 'unload' };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    const seq = ++this.projectCleanupSeq;
    void this.client.removeCockpitProject(projectId, { dryRun: true }).then(preview => {
      if (seq !== this.projectCleanupSeq || this.confirmDialog?.kind !== 'project-remove' || this.confirmDialog.projectId !== projectId) return;
      this.confirmDialog = { ...this.confirmDialog, loading: false, preview, error: undefined };
      this.renderConfirmDialog();
    }, error => {
      if (seq !== this.projectCleanupSeq || this.confirmDialog?.kind !== 'project-remove' || this.lifetime.signal.aborted) return;
      this.confirmDialog = { ...this.confirmDialog, loading: false, error: (error as Error).message };
      this.renderConfirmDialog();
    });
  }

  private async submitProjectRemove(): Promise<void> {
    const dlg = this.confirmDialog;
    if (dlg?.kind !== 'project-remove' || this.busy || !this.online || dlg.loading || dlg.preview?.blocked) return;
    const { projectId, projectName } = dlg;
    this.busy = true;
    this.render();
    try {
      const response = await this.client.removeCockpitProject(projectId, dlg.preview?.requiresConfirmation ? { worktreeAction: dlg.choice } : {});
      if (!response.removed) {
        // 预检之后情况变了（例如刚出现未合入改动）：按最新结果重新确认
        if (this.confirmDialog?.kind === 'project-remove') this.confirmDialog = { ...this.confirmDialog, preview: response };
        return;
      }
      if (response.projects) this.applyProjectList(response.projects);
      if (this.collapsedProjects.delete(projectId)) this.saveCollapsedProjects();
      if (this.newProjectId === projectId) this.newProjectId = '';
      this.closeConfirmDialog();
      const unloaded = response.unloadedWorktrees ? `，已冻结并释放 ${response.unloadedWorktrees} 个 Worktree` : '';
      this.showProjectNotice(`已从列表移除「${projectName}」${unloaded}。磁盘上的文件没动，重新添加同一个文件夹即可恢复历史会话`);
    } catch (error) {
      if (this.confirmDialog?.kind === 'project-remove') {
        const body = error as Error & { status?: number };
        this.confirmDialog = { ...this.confirmDialog, error: body.message };
      }
    } finally {
      this.busy = false;
      void this.refresh();
      this.render();
    }
  }

  /** 拖拽或键盘把项目挪到另一个项目前后：先乐观更新，保存失败回滚并提示 */
  private async moveProject(fromId: string, toId: string, placement: 'before' | 'after'): Promise<void> {
    const projects = cockpitProjects(this.data);
    const ids = projects.map(project => project.id);
    const next = reorderProjectIds(ids, fromId, toId, placement);
    if (next.join('\n') === ids.join('\n') || !this.online) return;
    const byId = new Map(projects.map(project => [project.id, project]));
    this.pendingProjectOrder = next;
    this.applyProjectList(next.map(id => byId.get(id)!));
    this.render();
    try {
      const response = await this.client.reorderCockpitProjects(next);
      if (this.pendingProjectOrder === next) this.applyProjectList(response.projects);
    } catch (error) {
      if (this.pendingProjectOrder === next) this.applyProjectList(projects);
      this.showProjectNotice(`没有保存项目顺序：${(error as Error).message}`, 'error');
    } finally {
      if (this.pendingProjectOrder === next) this.pendingProjectOrder = undefined;
      this.render();
    }
  }

  /** 拖拽中：按指针在目标行上半 / 下半决定插在前面还是后面，并画插入线 */
  private updateProjectDropTarget(group: HTMLElement | null, clientY: number): void {
    const drag = this.projectDrag;
    if (!drag) return;
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-project-group].is-drop-before, [data-project-group].is-drop-after')) {
      el.classList.remove('is-drop-before', 'is-drop-after');
    }
    const overId = group?.dataset.projectGroup;
    if (!group || !overId || overId === drag.id || !cockpitProjects(this.data).some(project => project.id === overId)) {
      drag.overId = undefined; drag.placement = undefined;
      return;
    }
    const row = group.querySelector<HTMLElement>('summary') ?? group;
    const rect = row.getBoundingClientRect();
    const placement: 'before' | 'after' = clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    drag.overId = overId; drag.placement = placement;
    group.classList.add(placement === 'before' ? 'is-drop-before' : 'is-drop-after');
  }

  private endProjectDrag(): void {
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-project-group].is-dragging, [data-project-group].is-drop-before, [data-project-group].is-drop-after')) {
      el.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after');
    }
    this.projectDrag = undefined;
  }

  private syncProcessDialogDraft(form: HTMLFormElement): void {
    if (this.confirmDialog?.kind !== 'process-governance') return;
    const fields = new FormData(form);
    this.confirmDialog = {
      ...this.confirmDialog,
      policyDraft: {
        idleTimeoutMinutes: String(fields.get('idleTimeoutMinutes') ?? '0').trim(),
        maxIdleHotProcesses: String(fields.get('maxIdleHotProcesses') ?? '').trim(),
        autoRetireOutdatedCodex: fields.has('autoRetireOutdatedCodex'),
        goalLongRunRemindMinutes: String(fields.get('goalLongRunRemindMinutes') ?? '60').trim(),
        delegationLongRunRemindMinutes: String(fields.get('delegationLongRunRemindMinutes') ?? '30').trim(),
      },
    };
  }

  private openProcessGovernanceDialog(notice?: { message: string; error?: boolean }): void {
    const seq = ++this.processGovernanceSeq;
    const prev = this.confirmDialog?.kind === 'process-governance' ? this.confirmDialog : undefined;
    this.confirmDialog = {
      kind: 'process-governance',
      loading: true,
      busy: false,
      data: prev?.data,
      notice,
      policyDraft: prev?.policyDraft,
    };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    void this.client.cockpitProcesses().then(data => {
      if (this.lifetime.signal.aborted || seq !== this.processGovernanceSeq || this.confirmDialog?.kind !== 'process-governance') return;
      this.confirmDialog = {
        ...this.confirmDialog,
        loading: false,
        data,
        error: undefined,
      };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
    }).catch(error => {
      if (this.lifetime.signal.aborted || seq !== this.processGovernanceSeq || this.confirmDialog?.kind !== 'process-governance') return;
      this.confirmDialog = {
        ...this.confirmDialog,
        loading: false,
        error: (error as Error).message,
      };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
    });
  }

  private async parkCurrentSession(item: CockpitItem): Promise<void> {
    await this.action(async () => {
      const result = await this.client.parkSession(item.workItem.id, { deferIfBusy: true });
      this.worktreeNotice = {
        workItemId: item.workItem.id,
        text: result.pending
          ? (result.reason ?? '将在当前轮次结束后自动休眠释放进程')
          : '会话进程已休眠释放，发消息将自动恢复',
      };
    });
  }

  private async runParkOneFromDialog(workItemId: string): Promise<void> {
    if (this.confirmDialog?.kind !== 'process-governance' || this.confirmDialog.busy) return;
    this.confirmDialog = { ...this.confirmDialog, busy: true, parkingId: workItemId, error: undefined, notice: undefined };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    try {
      const result = await this.client.parkSession(workItemId, { deferIfBusy: false });
      await this.refresh();
      const notice = result.alreadyParked
        ? { message: '该会话进程已处于休眠状态。' }
        : { message: '已休眠释放该会话进程，下次发消息将自动恢复。' };
      this.openProcessGovernanceDialog(notice);
    } catch (error) {
      if (this.confirmDialog?.kind === 'process-governance') {
        this.confirmDialog = { ...this.confirmDialog, busy: false, parkingId: undefined, error: (error as Error).message };
        this.confirmDialogKey = '';
        this.renderConfirmDialog();
      }
    }
  }

  private async runParkAllIdleFromDialog(): Promise<void> {
    if (this.confirmDialog?.kind !== 'process-governance' || this.confirmDialog.busy) return;
    this.confirmDialog = { ...this.confirmDialog, busy: true, error: undefined, notice: undefined };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    try {
      const result = await this.client.parkIdleProcesses();
      await this.refresh();
      const msg = result.parked.length > 0
        ? `已休眠释放 ${result.parked.length} 个空闲进程${result.skipped.length ? `，跳过 ${result.skipped.length} 个运行中或受保护会话` : ''}。`
        : '当前没有可安全休眠的空闲进程。';
      this.openProcessGovernanceDialog({ message: msg });
    } catch (error) {
      if (this.confirmDialog?.kind === 'process-governance') {
        this.confirmDialog = { ...this.confirmDialog, busy: false, error: (error as Error).message };
        this.confirmDialogKey = '';
        this.renderConfirmDialog();
      }
    }
  }

  private async submitProcessSettingsDialog(form: HTMLFormElement): Promise<void> {
    if (this.confirmDialog?.kind !== 'process-governance' || this.confirmDialog.busy) return;
    const fields = new FormData(form);
    const rawMins = String(fields.get('idleTimeoutMinutes') ?? '0').trim();
    const mins = Number(rawMins);
    const rawMaxHot = String(fields.get('maxIdleHotProcesses') ?? '').trim();
    const maxHot = rawMaxHot === '' ? Number.NaN : Number(rawMaxHot);
    const autoRetireOutdatedCodex = fields.has('autoRetireOutdatedCodex');
    const rawGoalRemind = String(fields.get('goalLongRunRemindMinutes') ?? '60').trim();
    const goalRemindMins = Number(rawGoalRemind);
    const rawDelegationRemind = String(fields.get('delegationLongRunRemindMinutes') ?? '30').trim();
    const delegationRemindMins = Number(rawDelegationRemind);
    const draft: ProcessPolicyDraft = {
      idleTimeoutMinutes: rawMins,
      maxIdleHotProcesses: rawMaxHot,
      autoRetireOutdatedCodex,
      goalLongRunRemindMinutes: rawGoalRemind,
      delegationLongRunRemindMinutes: rawDelegationRemind,
    };
    if (!Number.isFinite(mins) || mins < 0 || mins > 1440) {
      this.confirmDialog = { ...this.confirmDialog, policyDraft: draft, notice: { message: '空闲自动休眠时长无效', error: true } };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
      return;
    }
    if (!rawMaxHot || !/^\d+$/.test(rawMaxHot) || !Number.isInteger(maxHot) || maxHot < 0 || maxHot > 50) {
      this.confirmDialog = { ...this.confirmDialog, policyDraft: draft, notice: { message: '请填写 0 至 50 的整数作为热进程上限（0 表示不限）', error: true } };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
      return;
    }
    if (!Number.isFinite(goalRemindMins) || !Number.isInteger(goalRemindMins) || goalRemindMins < 0 || goalRemindMins > 1440) {
      this.confirmDialog = { ...this.confirmDialog, policyDraft: draft, notice: { message: '目标长时提醒时长无效', error: true } };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
      return;
    }
    if (!rawDelegationRemind || !/^\d+$/.test(rawDelegationRemind) || !Number.isInteger(delegationRemindMins) || delegationRemindMins < 0 || delegationRemindMins > 1440) {
      this.confirmDialog = { ...this.confirmDialog, policyDraft: draft, notice: { message: '协作子任务长时提醒时长无效', error: true } };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
      return;
    }
    this.confirmDialog = { ...this.confirmDialog, busy: true, policyDraft: draft, error: undefined, notice: undefined };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    try {
      const updated = await this.client.updateProcessSettings({
        idleTimeoutMs: Math.round(mins) * 60_000,
        maxIdleHotProcesses: maxHot,
        autoRetireOutdatedCodex,
        goalLongRunRemindMinutes: goalRemindMins,
        delegationLongRunRemindMinutes: delegationRemindMins,
      });
      await this.refresh();
      const parts: string[] = ['进程治理策略已保存并立即生效'];
      if (updated.evicted.length > 0) parts.push(`已休眠 ${updated.evicted.length} 个超限空闲进程`);
      if (updated.retiredOutdated > 0) parts.push(`已通知回收 ${updated.retiredOutdated} 个旧版 Codex 进程`);
      if (this.confirmDialog?.kind === 'process-governance') {
        this.confirmDialog = { ...this.confirmDialog, policyDraft: undefined };
      }
      this.openProcessGovernanceDialog({ message: `${parts.join('，')}。` });
    } catch (error) {
      if (this.confirmDialog?.kind === 'process-governance') {
        this.confirmDialog = { ...this.confirmDialog, busy: false, error: (error as Error).message };
        this.confirmDialogKey = '';
        this.renderConfirmDialog();
      }
    }
  }

  private openProjectCleanupDialog(projectId: string, projectName: string, resultNotice?: string): void {
    const reqSeq = ++this.projectCleanupSeq;
    this.confirmDialog = {
      kind: 'project-cleanup',
      projectId,
      projectName,
      loading: true,
      items: [],
      selected: [],
      forceConfirm: false,
      ...(resultNotice ? { resultNotice } : {}),
    };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    void this.client.cockpitWorktrees(projectId).then(res => {
      if (reqSeq !== this.projectCleanupSeq || this.lifetime.signal.aborted) return;
      if (this.confirmDialog?.kind !== 'project-cleanup' || this.confirmDialog.projectId !== projectId) return;
      const preselected = res.items.filter(item => item.safeDefault && !isBlockedInventoryItem(item)).map(item => item.id);
      this.confirmDialog = {
        kind: 'project-cleanup',
        projectId,
        projectName,
        loading: false,
        items: res.items,
        selected: preselected,
        forceConfirm: false,
        ...(resultNotice ? { resultNotice } : {}),
      };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
    }).catch(error => {
      if (reqSeq !== this.projectCleanupSeq || this.lifetime.signal.aborted) return;
      if (this.confirmDialog?.kind !== 'project-cleanup' || this.confirmDialog.projectId !== projectId) return;
      this.confirmDialog = {
        kind: 'project-cleanup',
        projectId,
        projectName,
        loading: false,
        items: [],
        selected: [],
        forceConfirm: false,
        error: `盘点失败：${(error as Error).message}`,
      };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
    });
  }

  private async runProjectCleanupDialog(): Promise<void> {
    if (this.confirmDialog?.kind !== 'project-cleanup' || this.busy || !this.online) return;
    const { projectId, projectName, items, selected, forceConfirm } = this.confirmDialog;
    const selectedSet = new Set(selected);
    const chosen = items.filter(item => selectedSet.has(item.id) && !isBlockedInventoryItem(item));
    if (!chosen.length) return;
    const hasDirty = chosen.some(isDirtyInventoryItem);
    if (hasDirty && !forceConfirm) return;
    const targets: WorktreeCleanupTarget[] = chosen.map(item => ({
      kind: item.kind,
      ...(item.projectId ? { projectId: item.projectId } : {}),
      ...(item.path ? { path: item.path } : {}),
      ...(item.branch ? { branch: item.branch } : {}),
      ...(item.workItemId ? { workItemId: item.workItemId } : {}),
    }));
    this.busy = true;
    this.confirmDialog = { ...this.confirmDialog, error: undefined, resultNotice: undefined };
    this.render();
    try {
      const result = await this.client.cleanupCockpitWorktrees(targets, hasDirty);
      const parts: string[] = [];
      if (result.cleaned.length) parts.push(`已清理 ${result.cleaned.length} 项（释放 ${formatWorktreeBytes(result.freedBytes)}）`);
      if (result.skipped.length) parts.push(`跳过 ${result.skipped.length} 项（${result.skipped[0].reason}）`);
      if (this.confirmDialog?.kind === 'project-cleanup' && this.confirmDialog.projectId === projectId) {
        this.openProjectCleanupDialog(projectId, projectName, parts.join('；') || '没有可清理的条目');
      }
      await this.refresh();
    } catch (error) {
      if (this.confirmDialog?.kind === 'project-cleanup' && this.confirmDialog.projectId === projectId) {
        this.confirmDialog = { ...this.confirmDialog, error: `清理失败：${(error as Error).message}` };
        this.confirmDialogKey = '';
      }
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private openLocalToWorktreeDialog(item: CockpitItem): void {
    const open = () => {
      const currentAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop ?? this.agentsForItem(item)[0]?.id ?? '';
      const initialModel = item.session.model?.requested?.trim() || 'default';
      const initialEffort = item.session.effort?.requested?.trim().toLowerCase() || 'default';
      this.confirmDialog = {
        kind: 'local-to-worktree',
        item,
        agentId: currentAgentId,
        model: initialModel,
        effort: initialEffort,
        includeLocalDirty: false,
        note: '',
      };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
    };
    if (item.workItem.id === this.selected) {
      this.guardWorkbenchUnsaved(open, {
        desc: '转到隔离工作区前是否保存以下文件的修改？',
        saveLabel: '保存并继续',
        discardChanges: true,
      });
      return;
    }
    open();
  }

  private async submitLocalToWorktree(): Promise<void> {
    if (this.confirmDialog?.kind !== 'local-to-worktree' || this.busy) return;
    const { item } = this.confirmDialog;
    const dialog = this.root.querySelector<HTMLDialogElement>('[data-session-confirm]');
    const agentId = dialog?.querySelector<HTMLSelectElement>('[data-l2w-agent]')?.value ?? this.confirmDialog.agentId;
    const model = (dialog?.querySelector<HTMLSelectElement>('[data-l2w-model]')?.value ?? this.confirmDialog.model ?? 'default').trim() || 'default';
    const effort = (dialog?.querySelector<HTMLSelectElement>('[data-l2w-effort]')?.value ?? this.confirmDialog.effort ?? 'default').trim().toLowerCase() || 'default';
    const includeLocalDirty = dialog?.querySelector<HTMLInputElement>('[data-l2w-include-dirty]')?.checked ?? this.confirmDialog.includeLocalDirty;
    const rawNote = dialog?.querySelector<HTMLTextAreaElement>('[data-l2w-note]')?.value ?? this.confirmDialog.note;
    const note = rawNote.trim();
    // 在校验错误或进入 busy 重画前先持久化草稿，避免用户输入丢失
    this.confirmDialog = { ...this.confirmDialog, agentId, model, effort, includeLocalDirty, note: rawNote, error: undefined };
    const round = item.session.rounds.at(-1)?.number ?? item.session.handoffReady?.round ?? 0;
    if (!agentId) {
      this.confirmDialog = { ...this.confirmDialog, error: '请选择执行 Agent' };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
      return;
    }
    if (round < 1) {
      this.confirmDialog = { ...this.confirmDialog, error: '尚无可转出的完成轮次' };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
      return;
    }
    const key = JSON.stringify(['l2w', item.stage.id, item.stage.attempts, round, agentId, model, effort, includeLocalDirty, note]);
    if (this.handoffRequest?.key !== key) this.handoffRequest = { key, requestId: globalThis.crypto.randomUUID() };
    const requestId = this.handoffRequest.requestId;
    const executeHandoff = async (stopActiveDelegations: boolean) => {
      const result = await this.client.handoffSession(
        item.stage.id,
        item.stage.attempts,
        {
          requestId,
          agentId,
          round,
          workspaceMode: 'worktree',
          includeLocalDirty,
          allowSameAgent: true,
          ...(model !== 'default' ? { model } : {}),
          ...(effort !== 'default' ? { effort } : {}),
          ...(note ? { note } : {}),
        },
        stopActiveDelegations ? { stopActiveDelegations: true } : undefined,
      );
      this.handoffRequest = undefined;
      this.closeConfirmDialog();
      await this.refresh();
      this.requestSelect(result.workItem.id);
    };
    this.busy = true;
    this.render();
    try {
      await executeHandoff(false);
    } catch (error) {
      const err = error as Error & {
        status?: number;
        code?: string;
        activeDelegations?: Array<{ id: string; title: string; targetAgentId: string; status: string }>;
      };
      if (err.status === 409 && err.code === 'ACTIVE_DELEGATIONS' && Array.isArray(err.activeDelegations)) {
        this.closeConfirmDialog();
        const applyGuard = () => {
          this.pendingActiveDelegationsGuard = {
            workItemId: item.workItem.id,
            actionLabel: '转到隔离工作区继续',
            activeDelegations: err.activeDelegations!,
            retry: async () => { await this.runGuardedLifecycleAction(item.workItem.id, '转到隔离工作区继续', executeHandoff, true); },
          };
          this.render();
        };
        if (this.selected !== item.workItem.id) this.requestSelect(item.workItem.id, { onAfterSelect: applyGuard });
        else applyGuard();
      } else if (this.confirmDialog?.kind === 'local-to-worktree') {
        this.confirmDialog = { ...this.confirmDialog, agentId, includeLocalDirty, note: rawNote, error: (error as Error).message };
        this.confirmDialogKey = '';
      }
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private renderContextMenu(): void {
    const shell = this.getShellRefs();
    const menu = shell ? shell.contextMenu : this.root.querySelector<HTMLElement>('[data-session-context-menu]');
    if (!menu) return;
    if (!this.contextMenu) {
      if (!menu.hidden) { menu.hidden = true; menu.innerHTML = ''; this.contextMenuKey = ''; }
      return;
    }
    const item = this.data?.items.find(candidate => candidate.workItem.id === this.contextMenu!.workItemId);
    if (!item) {
      this.closeContextMenu();
      return;
    }
    const disabled = !this.online || this.busy ? ' disabled' : '';
    const archived = isArchivedSession(item);
    const canUnarchive = Boolean(item.workItem.archivedAt) && item.session.state !== 'accepted';
    const wsMode = effectiveSessionWorkspaceMode(item);
    const unloaded = isWorktreeUnloaded(item);
    const pinned = isWorktreePinned(item);
    const canTogglePin = wsMode === 'worktree';
    const canUnloadWorktree = wsMode === 'worktree' && !unloaded && Boolean(item.session.worktree)
      && item.stage.attempts > 0 && item.session.state !== 'running' && item.session.state !== 'elsewhere'
      && !item.session.pendingInputs.length && !item.session.approvals.some(a => a.status === 'pending');
    const canRehydrateWorktree = unloaded && item.stage.attempts > 0;
    const canLocalToWorktree = wsMode === 'local' && item.session.workspace?.isGitRepo !== false
      && item.stage.attempts > 0 && item.session.rounds.length > 0 && item.session.state !== 'running' && item.session.state !== 'elsewhere'
      && !item.session.pendingInputs.length && !item.session.approvals.some(a => a.status === 'pending');
    const nextKey = JSON.stringify([item.workItem.id, archived, canUnarchive, canTogglePin, pinned, canUnloadWorktree, canRehydrateWorktree, canLocalToWorktree, this.contextMenu.x, this.contextMenu.y, this.online, this.busy]);
    if (this.contextMenuKey === nextKey && !menu.hidden) return;
    this.contextMenuKey = nextKey;
    const rows: string[] = [];
    if (!archived) {
      rows.push(`<button type="button" class="cockpit-menu-row cockpit-context-item" role="menuitem" data-context-action="archive"${disabled}>${RAIL_ICONS.archive}<span>归档</span></button>`);
    } else if (canUnarchive) {
      rows.push(`<button type="button" class="cockpit-menu-row cockpit-context-item" role="menuitem" data-context-action="unarchive"${disabled}>${RAIL_ICONS.unarchive}<span>取消归档</span></button>`);
    }
    if (canLocalToWorktree) {
      rows.push(`<button type="button" class="cockpit-menu-row cockpit-context-item" role="menuitem" data-context-action="local-to-worktree"${disabled}>${WORKTREE_BADGE_ICON}<span>转到独立 Worktree 继续…</span></button>`);
    }
    if (canTogglePin) {
      rows.push(`<button type="button" class="cockpit-menu-row cockpit-context-item" role="menuitem" data-context-action="toggle-pin"${disabled}>${pinned ? RAIL_ICONS.unlock : RAIL_ICONS.lock}<span>${pinned ? '取消锁定' : '锁定（不自动清理）'}</span></button>`);
    }
    if (canUnloadWorktree) {
      rows.push(`<button type="button" class="cockpit-menu-row cockpit-context-item" role="menuitem" data-context-action="unload-worktree"${disabled}>${RAIL_ICONS.unload}<span>立即卸载释放磁盘</span></button>`);
    } else if (canRehydrateWorktree) {
      rows.push(`<button type="button" class="cockpit-menu-row cockpit-context-item" role="menuitem" data-context-action="rehydrate-worktree"${disabled}>${RAIL_ICONS.rehydrate}<span>恢复工作区</span></button>`);
    }
    if (rows.length) rows.push('<div class="cockpit-context-sep" role="separator"></div>');
    rows.push(`<button type="button" class="cockpit-menu-row cockpit-context-item is-danger" role="menuitem" data-context-action="delete"${disabled}>${RAIL_ICONS.trash}<span>删除…</span></button>`);
    menu.innerHTML = rows.join('');
    menu.hidden = false;
    applyFixedViewportCoords(menu, { left: this.contextMenu.x, top: this.contextMenu.y });
    if (typeof window !== 'undefined') {
      const rect = menu.getBoundingClientRect();
      const pad = 8;
      const width = rect.width || 168;
      const height = rect.height || 84;
      const maxX = Math.max(pad, window.innerWidth - width - pad);
      const maxY = Math.max(pad, window.innerHeight - height - pad);
      applyFixedViewportCoords(menu, {
        left: Math.max(pad, Math.min(this.contextMenu.x, maxX)),
        top: Math.max(pad, Math.min(this.contextMenu.y, maxY)),
      });
    }
  }

  private requestArchiveSession(item: CockpitItem): void {
    const proceed = () => {
      if (item.session.state === 'running') {
        this.confirmDialog = { kind: 'archive-running', item };
        this.confirmDialogKey = '';
        this.renderConfirmDialog();
        return;
      }
      void this.archiveSession(item.workItem.id, true);
    };
    if (item.workItem.id === this.selected) {
      this.guardWorkbenchUnsaved(proceed, {
        desc: '归档当前会话前是否保存以下文件的修改？',
        saveLabel: '保存并继续',
        discardChanges: true,
      });
      return;
    }
    proceed();
  }

  private openDeleteConfirm(item: CockpitItem): void {
    const open = () => {
      const reqSeq = ++this.deletePreviewSeq;
      this.confirmDialog = { kind: 'delete', item, loading: true, removeWorktree: false };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
      void this.client.previewDeleteCockpitSession(item.workItem.id).then(preview => {
        if (reqSeq !== this.deletePreviewSeq || this.lifetime.signal.aborted) return;
        if (this.confirmDialog?.kind !== 'delete' || this.confirmDialog.item.workItem.id !== item.workItem.id) return;
        this.confirmDialog = {
          kind: 'delete',
          item,
          loading: false,
          preview,
          removeWorktree: Boolean(preview.worktree?.defaultRemove),
        };
        this.confirmDialogKey = '';
        this.renderConfirmDialog();
      }).catch(error => {
        if (reqSeq !== this.deletePreviewSeq || this.lifetime.signal.aborted) return;
        if (this.confirmDialog?.kind !== 'delete' || this.confirmDialog.item.workItem.id !== item.workItem.id) return;
        this.confirmDialog = {
          kind: 'delete',
          item,
          loading: false,
          previewError: (error as Error).message,
          removeWorktree: false,
        };
        this.confirmDialogKey = '';
        this.renderConfirmDialog();
      });
    };
    if (item.workItem.id === this.selected) {
      this.guardWorkbenchUnsaved(open, {
        desc: '删除当前会话前是否保存以下文件的修改？',
        saveLabel: '保存并继续',
        discardChanges: true,
      });
      return;
    }
    open();
  }

  private closeConfirmDialog(): void {
    this.deletePreviewSeq++;
    this.projectCleanupSeq++;
    this.projectInspectSeq++;
    clearTimeout(this.projectInspectTimer);
    this.mobileSettingsLoadSeq++;
    this.mobileSettingsCtrl?.destroy();
    this.mobileSettingsCtrl = undefined;
    this.confirmDialog = null;
    this.confirmDialogKey = '';
    this.confirmBackdropDown = false;
    const dialog = this.root.querySelector<HTMLDialogElement>('[data-session-confirm]');
    if (dialog) {
      dialog.classList.remove('is-wide');
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      else dialog.removeAttribute('open');
      dialog.innerHTML = '';
    }
  }

  /**
   * 仅纳入弹窗的结构性字段，排除输入草稿与勾选草稿（name、note、agentId、includeLocalDirty、removeWorktree、selected、forceConfirm），
   * 避免 1.5s 轮询重画 innerHTML 打断输入焦点或冲掉未提交草稿。
   */
  private confirmDialogRenderKey(): string {
    const dlg = this.confirmDialog;
    if (!dlg) return '';
    switch (dlg.kind) {
      case 'archive-running':
        return JSON.stringify([dlg.kind, dlg.item.workItem.id, effectiveSessionWorkspaceMode(dlg.item), this.online, this.busy]);
      case 'apply-conflict':
        return JSON.stringify([dlg.kind, dlg.item.workItem.id, dlg.files, dlg.message, this.online, this.busy]);
      case 'create-branch':
        return JSON.stringify([
          dlg.kind,
          dlg.item.workItem.id,
          isWorktreeUnloaded(dlg.item),
          Boolean(dlg.item.session.workspace?.archiveDirty),
          dlg.error ?? '',
          this.online,
          this.busy,
        ]);
      case 'discard-snapshot':
        return JSON.stringify([dlg.kind, dlg.item.workItem.id, this.online, this.busy]);
      case 'project-add-path':
        // 只按种类建一次；预览、错误与按钮由 syncProjectAddPathControls 就地更新，不打断输入
        return JSON.stringify([dlg.kind, dlg.relocate?.projectId ?? '']);
      case 'project-rename':
        return JSON.stringify([dlg.kind, dlg.projectId, dlg.error ?? '', this.online, this.busy]);
      case 'project-settings': {
        const project = cockpitProjects(this.data).find(candidate => candidate.id === dlg.projectId);
        return JSON.stringify([dlg.kind, dlg.projectId, dlg.accountPolicies, dlg.error ?? '', this.online, this.busy,
          project ? [project.name, project.workspaceDir, project.pathExists, project.gitRoot, project.relativeSubdir, project.currentBranch, project.headSha, project.remoteLabel, project.isGitRepo, project.origin] : null]);
      }
      case 'project-remove':
        return JSON.stringify([dlg.kind, dlg.projectId, dlg.loading, dlg.preview ?? null, dlg.error ?? '', this.online, this.busy]);
      case 'local-to-worktree':
        return JSON.stringify([
          dlg.kind,
          dlg.item.workItem.id,
          (this.data?.agents ?? []).map(agent => [agent.id, agentDisplayName(agent), agent.models]),
          dlg.error ?? '',
          this.online,
          this.busy,
        ]);
      case 'project-cleanup':
        return JSON.stringify([
          dlg.kind,
          dlg.projectId,
          dlg.projectName,
          dlg.loading,
          dlg.items.map(item => [item.id, item.kind, item.changeStatus.kind, item.liveProcess, item.externalProcess, item.sizeBytes, item.reason]),
          dlg.error ?? '',
          dlg.resultNotice ?? '',
          this.online,
          this.busy,
        ]);
      case 'delete':
        return JSON.stringify([
          dlg.kind,
          dlg.item.workItem.id,
          dlg.loading,
          dlg.preview ?? null,
          dlg.previewError ?? '',
          this.online,
          this.busy,
        ]);
      case 'mobile-pairing':
        return JSON.stringify([dlg.kind]);
      case 'process-governance':
        return JSON.stringify([
          dlg.kind,
          dlg.loading,
          dlg.busy,
          dlg.parkingId ?? '',
          dlg.data ?? null,
          dlg.error ?? '',
          dlg.notice ?? null,
          dlg.policyDraft ?? null,
          this.online,
          this.busy,
        ]);
      case 'workbench-unsaved':
        return JSON.stringify([
          dlg.kind,
          dlg.action,
          dlg.tabId ?? '',
          dlg.files,
          Boolean(dlg.saving),
          dlg.error ?? '',
          dlg.promptDesc ?? '',
          dlg.saveLabel ?? '',
          this.online,
          Boolean(this.current),
        ]);
    }
  }

  /** 项目清理弹窗勾选变化时原位同步脏项警告与提交按钮，不重画列表以免重置滚动与焦点 */
  private syncProjectCleanupControls(dialog: HTMLDialogElement): void {
    if (this.confirmDialog?.kind !== 'project-cleanup') return;
    const { loading, items, selected, forceConfirm, error } = this.confirmDialog;
    const selectedSet = new Set(selected);
    const selectedItems = items.filter(item => selectedSet.has(item.id) && !isBlockedInventoryItem(item));
    const dirtySelected = selectedItems.filter(isDirtyInventoryItem);
    const disabled = !this.online || this.busy;
    const canRun = !loading && !disabled && selectedItems.length > 0 && (dirtySelected.length === 0 || forceConfirm);

    const errEl = dialog.querySelector<HTMLElement>('[data-project-cleanup-error]');
    if (errEl) {
      errEl.textContent = error ?? '';
      errEl.hidden = !error;
    }

    const dirtySlot = dialog.querySelector<HTMLElement>('[data-project-cleanup-dirty-slot]');
    if (dirtySlot) {
      if (dirtySelected.length === 0) {
        dirtySlot.innerHTML = '';
      } else {
        const existingBox = dirtySlot.querySelector<HTMLInputElement>('[data-project-cleanup-force-confirm]');
        const existingText = dirtySlot.querySelector<HTMLElement>('[data-project-cleanup-dirty-text]');
        const warnCopy = `已勾选 ${dirtySelected.length} 项包含未提交改动或未合并提交，确认永久丢弃这些改动并清理`;
        if (existingBox && existingText) {
          existingBox.checked = forceConfirm;
          existingBox.disabled = disabled;
          existingText.textContent = warnCopy;
        } else {
          dirtySlot.innerHTML = `<label class="cockpit-cleanup-force-warn" data-project-cleanup-dirty-warn role="alert">
            <input type="checkbox" data-project-cleanup-force-confirm${forceConfirm ? ' checked' : ''}${disabled ? ' disabled' : ''}>
            <span data-project-cleanup-dirty-text>${warnCopy}</span>
          </label>`;
        }
      }
    }

    const runBtn = dialog.querySelector<HTMLButtonElement>('[data-project-cleanup-run]');
    if (runBtn) {
      runBtn.disabled = !canRun;
      runBtn.className = dirtySelected.length > 0 ? 'cockpit-btn-danger' : 'btn-ink';
      runBtn.textContent = `清理所选项（${selectedItems.length}）`;
    }
    this.confirmDialogKey = this.confirmDialogRenderKey();
  }

  private renderLocalToWorktreeModelRowParts(
    item: CockpitItem,
    agentId: string,
    model: string,
    effort: string,
    disabled: string,
  ): { hasEffort: boolean; html: string } {
    const selectedAgent = this.agentsForItem(item).find(candidate => candidate.id === agentId);
    const modelOptions = effectiveAgentModels(selectedAgent, model !== 'default' ? model : undefined);
    const modelSelectHtml = modelOptions.map(opt => {
      const label = opt.value === 'default' ? (selectedAgent?.defaultModel ? `默认 (${selectedAgent.defaultModel})` : '默认') : opt.label;
      return `<option value="${esc(opt.value)}"${opt.value === model ? ' selected' : ''}>${esc(label)}</option>`;
    }).join('');
    const effortMeta = resolveModelEffortMeta(modelOptions, model, effort);
    const hasEffort = effortMeta.supported.length > 1;
    const effortFieldHtml = hasEffort
      ? `<label class="cockpit-branch-field">
          <span>推理强度</span>
          <select class="cockpit-branch-input" data-l2w-effort${disabled}>
            <option value="default"${effort === 'default' ? ' selected' : ''}>默认${effortMeta.defaultEffort ? ` (${esc(effortMeta.defaultEffort)})` : ''}</option>
            ${effortMeta.supported.map(lv => `<option value="${esc(lv)}"${lv === effort ? ' selected' : ''}>${esc(lv)}</option>`).join('')}
          </select>
        </label>`
      : '';
    return {
      hasEffort,
      html: `<label class="cockpit-branch-field">
          <span>模型</span>
          <select class="cockpit-branch-input" data-l2w-model${disabled}>${modelSelectHtml}</select>
        </label>
        ${effortFieldHtml}`,
    };
  }

  private renderConfirmDialog(): void {
    const shell = this.getShellRefs();
    const dialog = shell ? shell.confirmDialog : this.root.querySelector<HTMLDialogElement>('[data-session-confirm]');
    if (!dialog) return;
    if (!this.confirmDialog) {
      if (dialog.open || dialog.hasAttribute('open')) this.closeConfirmDialog();
      return;
    }
    const disabled = !this.online || this.busy ? ' disabled' : '';
    const key = this.confirmDialogRenderKey();
    if (this.confirmDialogKey === key && (dialog.open || dialog.hasAttribute('open'))) {
      if (this.confirmDialog.kind === 'project-add-path') this.syncProjectAddPathControls();
      return;
    }
    this.confirmDialogKey = key;
    dialog.classList.toggle('is-wide', this.confirmDialog.kind === 'project-cleanup' || this.confirmDialog.kind === 'process-governance' || this.confirmDialog.kind === 'mobile-pairing');

    if (this.confirmDialog.kind !== 'mobile-pairing' && this.mobileSettingsCtrl) {
      this.mobileSettingsLoadSeq++;
      this.mobileSettingsCtrl.destroy();
      this.mobileSettingsCtrl = undefined;
    }

    if (this.confirmDialog.kind === 'mobile-pairing') {
      this.mobileSettingsCtrl?.destroy();
      this.mobileSettingsCtrl = undefined;
      const loadSeq = ++this.mobileSettingsLoadSeq;
      dialog.innerHTML = '<div data-mob-dialog-host><p class="setup-note">正在加载手机配对…</p></div>';
      const host = dialog.querySelector<HTMLElement>('[data-mob-dialog-host]');
      if (host) {
        void import('./mobile-settings.js').then(({ MobileSettingsController }) => {
          if (this.lifetime.signal.aborted || loadSeq !== this.mobileSettingsLoadSeq || this.confirmDialog?.kind !== 'mobile-pairing' || !host.isConnected) {
            return;
          }
          host.innerHTML = '';
          this.mobileSettingsCtrl = new MobileSettingsController({
            container: host,
            client: this.client,
            mode: 'dialog',
            onClose: () => this.closeConfirmDialog(),
          });
        }).catch(() => {
          if (loadSeq === this.mobileSettingsLoadSeq && host.isConnected) {
            host.innerHTML = '<p class="setup-note">加载手机配对失败，请重试。</p>';
          }
        });
      }
    } else if (this.confirmDialog.kind === 'process-governance') {
      dialog.innerHTML = processesDialogHtml({
        data: this.confirmDialog.data,
        loading: this.confirmDialog.loading,
        busy: this.confirmDialog.busy || !this.online,
        parkingId: this.confirmDialog.parkingId,
        error: this.confirmDialog.error,
        notice: this.confirmDialog.notice,
        policyDraft: this.confirmDialog.policyDraft,
      });
    } else if (this.confirmDialog.kind === 'workbench-unsaved') {
      const { files, saving, promptDesc, saveLabel } = this.confirmDialog;
      const listHtml = files.length
        ? `<ul class="cockpit-conflict-files">${files.map(file => `<li><code>${esc(file)}</code></li>`).join('')}</ul>`
        : '';
      const btnDisabled = saving ? ' disabled' : '';
      const saveDisabled = !this.online || !this.current || saving ? ' disabled' : '';
      dialog.innerHTML = `<div class="cockpit-confirm-card" data-wb-unsaved-dialog>
        <h2>有尚未保存的文件修改</h2>
        <p class="cockpit-confirm-desc">${esc(promptDesc ?? '关闭前是否保存以下文件的修改？')}</p>
        ${listHtml}
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${btnDisabled}>取消</button>
          <button type="button" class="btn-line" data-wb-unsaved-discard${btnDisabled}>放弃更改</button>
          <button type="button" class="btn-ink" data-wb-unsaved-save${saveDisabled}>${saving ? '保存中…' : esc(saveLabel ?? '保存并关闭')}</button>
        </div>
      </div>`;
    } else if (this.confirmDialog.kind === 'archive-running') {
      const { item } = this.confirmDialog;
      const archiveDesc = effectiveSessionWorkspaceMode(item) === 'worktree'
        ? '该会话正在运行，归档将停止当前执行进程，并自动保存改动快照后释放 Worktree 目录；完整对话与改动随时可查，取消归档可恢复继续。'
        : '该会话正在运行，归档将停止当前执行进程；完整对话记录会保留，随时可以取消归档后继续。';
      dialog.innerHTML = `<div class="cockpit-confirm-card">
        <h2>归档运行中的会话？</h2>
        <p class="cockpit-confirm-target"><span class="n">#${esc(callsign(item.workItem.id))}</span> ${esc(item.workItem.title)}</p>
        <p class="cockpit-confirm-desc">${archiveDesc}</p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${disabled}>取消</button>
          <button type="button" class="btn-ink" data-confirm-archive${disabled}>停止并归档</button>
        </div>
      </div>`;
    } else if (this.confirmDialog.kind === 'apply-conflict') {
      const { item, files, message } = this.confirmDialog;
      const filesHtml = files.length
        ? `<ul class="cockpit-conflict-files" data-apply-conflict-files>${files.map(file => `<li><code>${esc(file)}</code></li>`).join('')}</ul>`
        : '';
      dialog.innerHTML = `<div class="cockpit-confirm-card" data-apply-conflict-dialog>
        <h2>无法直接应用回本地</h2>
        <p class="cockpit-confirm-target"><span class="n">#${esc(callsign(item.workItem.id))}</span> ${esc(item.workItem.title)}</p>
        <p class="cockpit-confirm-desc">${esc(message)}</p>
        ${filesHtml}
        <p class="cockpit-confirm-foot">主仓库工作区与暂存区未做任何改动。创建分支后可在终端合并并手动处理冲突。</p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${disabled}>取消</button>
          <button type="button" class="btn-ink" data-apply-conflict-branch${disabled}>创建分支去终端合并</button>
        </div>
      </div>`;
    } else if (this.confirmDialog.kind === 'project-add-path') {
      const { path, relocate } = this.confirmDialog;
      const where = isLoopbackCoreUrl(this.client.baseUrl) ? '本机' : '核心所在机器上';
      dialog.innerHTML = `<form class="cockpit-confirm-card" data-project-add-form>
        <h2>${relocate ? '重新定位文件夹' : '添加本地项目'}</h2>
        ${relocate ? `<p class="cockpit-confirm-target">${esc(relocate.projectName)}</p><p class="cockpit-confirm-desc">项目和它的会话保持不变，只是改指向新的文件夹。</p>` : ''}
        <label class="cockpit-branch-field"><span>${where}的文件夹路径</span><input type="text" class="cockpit-branch-input" data-project-path-input value="${esc(path)}" maxlength="2048" placeholder="~/code/my-app" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        <div class="cockpit-path-preview" data-project-path-preview role="status" hidden></div>
        <p class="cockpit-confirm-error" data-project-path-error role="alert" hidden></p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel>取消</button>
          <button type="submit" class="btn-ink" data-project-path-submit disabled>添加</button>
        </div>
      </form>`;
      this.syncProjectAddPathControls();
    } else if (this.confirmDialog.kind === 'create-branch') {
      const { item, name, error } = this.confirmDialog;
      const unloadedDirty = isWorktreeUnloaded(item) && Boolean(item.session.workspace?.archiveDirty);
      const hint = unloadedDirty
        ? '当前工作区已释放且包含未提交改动，创建分支时将自动在分支顶部封装一笔 WIP 提交（不重建磁盘目录），之后卸载目录也会保留此分支。'
        : isWorktreeUnloaded(item)
          ? '将在主仓库基于归档提交直接创建具名分支（不重建磁盘目录），并永久保留该分支。'
          : '将在当前 Worktree 执行切出新分支并保留所有未提交改动；后续卸载目录时不会自动删除该具名分支。';
      dialog.innerHTML = `<form class="cockpit-confirm-card" data-create-branch-form>
        <h2>创建本地分支</h2>
        <p class="cockpit-confirm-target"><span class="n">#${esc(callsign(item.workItem.id))}</span> ${esc(item.workItem.title)}</p>
        <p class="cockpit-confirm-desc">${hint}</p>
        <label class="cockpit-branch-field"><span>分支名称</span><input type="text" class="cockpit-branch-input" data-branch-name-input value="${esc(name)}" maxlength="200" placeholder="agent-os/my-branch"${disabled}></label>
        <p class="cockpit-confirm-error" data-branch-error role="alert"${error ? '' : ' hidden'}>${esc(error ?? '')}</p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${disabled}>取消</button>
          <button type="submit" class="btn-ink" data-confirm-create-branch${disabled}>创建分支</button>
        </div>
      </form>`;
    } else if (this.confirmDialog.kind === 'discard-snapshot') {
      const { item } = this.confirmDialog;
      dialog.innerHTML = `<div class="cockpit-confirm-card" data-discard-snapshot-dialog>
        <h2>丢弃未合入的归档快照？</h2>
        <p class="cockpit-confirm-target"><span class="n">#${esc(callsign(item.workItem.id))}</span> ${esc(item.workItem.title)}</p>
        <p class="cockpit-confirm-desc">将永久删除该会话冻结在主仓库中的未合入归档快照，之后无法再通过此快照应用改动、创建分支或还原未提交文件；对话记录本身仍保留。</p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${disabled}>取消</button>
          <button type="button" class="cockpit-btn-danger" data-confirm-discard-snapshot${disabled}>确认丢弃</button>
        </div>
      </div>`;
    } else if (this.confirmDialog.kind === 'local-to-worktree') {
      const { item, agentId, model, effort, includeLocalDirty, note, error } = this.confirmDialog;
      const currentAgentId = item.stage.agentId ?? item.workItem.requestedAgents?.develop;
      const agents = this.agentsForItem(item);
      const agentOptions = agents.map(agent => {
        const suffix = agent.id === currentAgentId ? '（保持当前 Agent）' : '';
        return `<option value="${esc(agent.id)}"${agent.id === agentId ? ' selected' : ''}>${esc(agentDisplayName(agent))}${suffix}</option>`;
      }).join('');
      const modelRow = this.renderLocalToWorktreeModelRowParts(item, agentId, model, effort, disabled);
      dialog.innerHTML = `<form class="cockpit-confirm-card" data-local-to-worktree-form data-local-to-worktree-dialog>
        <h2>转到独立 Worktree 继续</h2>
        <p class="cockpit-confirm-target"><span class="n">#${esc(callsign(item.workItem.id))}</span> ${esc(item.workItem.title)}</p>
        <p class="cockpit-confirm-desc">将在同一项目下新建独立的 Detached HEAD Worktree 会话，保留本次讨论上下文并支持随时回跳原本地会话；主仓库工作区不受影响。</p>
        <label class="cockpit-branch-field">
          <span>执行 Agent</span>
          <select class="cockpit-branch-input" data-l2w-agent${disabled}>${agentOptions}</select>
        </label>
        <div class="cockpit-l2w-model-row${modelRow.hasEffort ? ' has-effort' : ''}" data-l2w-model-row>${modelRow.html}</div>
        <label class="cockpit-confirm-check cockpit-l2w-check">
          <input type="checkbox" data-l2w-include-dirty${includeLocalDirty ? ' checked' : ''}${disabled}>
          <span>带入主仓库当前未提交改动（不勾选则基于干净 HEAD 创建）</span>
        </label>
        <label class="cockpit-branch-field">
          <span>补充说明（可选）</span>
          <textarea class="cockpit-l2w-note" data-l2w-note rows="3" maxlength="8000" placeholder="例如：开始按刚才讨论的方案改代码并补齐测试"${disabled}>${esc(note)}</textarea>
        </label>
        <p class="cockpit-confirm-error" data-l2w-error role="alert"${error ? '' : ' hidden'}>${esc(error ?? '')}</p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${disabled}>取消</button>
          <button type="submit" class="btn-ink" data-confirm-local-to-worktree${disabled}>创建 Worktree 会话</button>
        </div>
      </form>`;
    } else if (this.confirmDialog.kind === 'project-cleanup') {
      const { projectName, loading, items, selected, forceConfirm, error, resultNotice } = this.confirmDialog;
      const selectedSet = new Set(selected);
      const selectedItems = items.filter(item => selectedSet.has(item.id) && !isBlockedInventoryItem(item));
      const dirtySelected = selectedItems.filter(isDirtyInventoryItem);
      const canRun = !loading && !this.busy && this.online && selectedItems.length > 0 && (dirtySelected.length === 0 || forceConfirm);
      const listHtml = loading
        ? '<p class="setup-note">正在盘点本项目 Worktree 与遗留分支…</p>'
        : items.length === 0
          ? (error ? '' : '<p class="setup-note" data-project-cleanup-empty>本项目当前没有需要清理的 Worktree、孤儿目录或遗留 agent-os/* 分支。</p>')
          : `<ul class="cockpit-cleanup-list" data-project-cleanup-list>${items.map(item => {
              const blocked = isBlockedInventoryItem(item);
              const dirty = isDirtyInventoryItem(item);
              const badge = formatWorktreeChangeStatus(item.changeStatus);
              const checked = selectedSet.has(item.id) && !blocked;
              const label = item.title
                ? `#${callsign(item.workItemId ?? '')} ${item.title}`
                : item.branch ?? item.path ?? item.id;
              const meta = [item.path, item.reason, item.sizeBytes !== undefined ? formatWorktreeBytes(item.sizeBytes) : undefined].filter(Boolean).join(' · ');
              return `<li class="cockpit-cleanup-item${dirty ? ' is-dirty' : ''}${blocked ? ' is-blocked' : ''}" data-project-cleanup-item="${esc(item.id)}" data-cleanup-kind="${item.kind}">
                <label class="cockpit-cleanup-check">
                  <input type="checkbox" data-project-cleanup-select="${esc(item.id)}"${checked ? ' checked' : ''}${blocked || !this.online || this.busy ? ' disabled' : ''}>
                  <span class="cockpit-cleanup-body">
                    <span class="cockpit-cleanup-top">
                      <span class="cockpit-cleanup-kind is-${item.kind}">${esc(WORKTREE_KIND_LABELS[item.kind])}</span>
                      <span class="cockpit-cleanup-name">${esc(label)}</span>
                      ${badge ? `<span class="cockpit-cleanup-status is-${badge.tone}">${esc(badge.label)}</span>` : ''}
                    </span>
                    ${meta ? `<span class="cockpit-cleanup-meta">${esc(meta)}</span>` : ''}
                  </span>
                </label>
              </li>`;
            }).join('')}</ul>`;
      const errorHtml = `<p class="cockpit-confirm-warn" data-project-cleanup-error role="alert"${error ? '' : ' hidden'}>${esc(error ?? '')}</p>`;
      const dirtyWarnHtml = dirtySelected.length > 0
        ? `<label class="cockpit-cleanup-force-warn" data-project-cleanup-dirty-warn role="alert">
            <input type="checkbox" data-project-cleanup-force-confirm${forceConfirm ? ' checked' : ''}${disabled}>
            <span data-project-cleanup-dirty-text>已勾选 ${dirtySelected.length} 项包含未提交改动或未合并提交，确认永久丢弃这些改动并清理</span>
          </label>`
        : '';
      const noticeHtml = resultNotice
        ? `<p class="cockpit-cleanup-result" data-project-cleanup-result role="status">${esc(resultNotice)}</p>`
        : '';
      dialog.innerHTML = `<div class="cockpit-confirm-card cockpit-cleanup-card" data-project-cleanup-dialog>
        <h2>清理项目 Worktree 与遗留分支</h2>
        <p class="cockpit-confirm-target">${esc(projectName)}</p>
        <p class="cockpit-confirm-desc">默认仅勾选零改动与已合入项，绝不误删未合并改动、运行中或外部终端占用的目录；清理结束后自动执行 git worktree prune。</p>
        ${noticeHtml}
        ${errorHtml}
        ${listHtml}
        <div data-project-cleanup-dirty-slot>${dirtyWarnHtml}</div>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-ghost" data-project-cleanup-refresh${loading || this.busy ? ' disabled' : ''}>刷新</button>
          <button type="button" class="btn-line" data-confirm-cancel${disabled}>关闭</button>
          <button type="button" class="${dirtySelected.length > 0 ? 'cockpit-btn-danger' : 'btn-ink'}" data-project-cleanup-run${canRun ? '' : ' disabled'}>清理所选项（${selectedItems.length}）</button>
        </div>
      </div>`;
    } else if (this.confirmDialog.kind === 'project-rename') {
      const { projectId, name, defaultName, error } = this.confirmDialog;
      const current = cockpitProjects(this.data).find(project => project.id === projectId);
      dialog.innerHTML = `<form class="cockpit-confirm-card" data-project-rename-form>
        <h2>重命名项目</h2>
        <label class="cockpit-branch-field"><span>名称</span><input type="text" class="cockpit-branch-input" data-project-rename-input value="${esc(name)}" maxlength="200" placeholder="${esc(defaultName)}" autocomplete="off" spellcheck="false"${disabled}></label>
        <p class="cockpit-confirm-desc">只改侧栏里显示的名字，不动磁盘上的文件夹。留空用文件夹名「${esc(defaultName)}」。</p>
        ${current?.workspaceDir ? `<code class="cockpit-path-preview-path">${esc(current.workspaceDir)}</code>` : ''}
        <p class="cockpit-confirm-error" data-project-rename-error role="alert"${error ? '' : ' hidden'}>${esc(error ?? '')}</p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${this.busy ? ' disabled' : ''}>取消</button>
          <button type="submit" class="btn-ink" data-project-rename-submit${disabled}>保存</button>
        </div>
      </form>`;
    } else if (this.confirmDialog.kind === 'project-settings') {
      const { projectId, setupCommand, cleanupCommand, accountPolicies, error } = this.confirmDialog;
      const project = cockpitProjects(this.data).find(candidate => candidate.id === projectId);
      const facts: Array<[string, string]> = [];
      if (project?.workspaceDir) facts.push(['本地路径', project.pathExists === false ? `${project.workspaceDir}（不存在）` : project.workspaceDir]);
      if (project?.isGitRepo === false) facts.push(['Git', '非 Git 目录，只能在本地目录运行']);
      else if (project?.isGitRepo) {
        if (project.gitRoot && project.gitRoot !== project.workspaceDir) facts.push(['仓库根目录', project.gitRoot]);
        if (project.relativeSubdir) facts.push(['仓库子目录', project.relativeSubdir]);
        facts.push(['当前分支', project.currentBranch ?? (project.headSha ? `分离 HEAD ${project.headSha.slice(0, 7)}` : '未知')]);
        if (project.remoteLabel) facts.push(['远端', project.remoteLabel]);
      }
      facts.push(['来源', project?.origin === 'config' ? '核心配置文件' : '在驾驶舱添加']);
      const hasCustomPolicy = (['claude-code', 'codex', 'agy'] as const).some(eng => {
        const p = accountPolicies[eng];
        return p && (p.mode !== 'inherit' || p.blockRelays);
      });
      const policyRows = (['claude-code', 'codex', 'agy'] as const).map(eng => {
        const p = accountPolicies[eng] ?? { mode: 'inherit' as const, allowedAccountIds: [], blockRelays: false };
        const accounts = this.data?.engines?.find(e => e.engine === eng)?.accountsPreview ?? [];
        const accountOpts = accounts.length
          ? accounts.map(acc => `<option value="${esc(acc.id)}"${p.allowedAccountIds.includes(acc.id) ? ' selected' : ''}>${esc(acc.label)}</option>`).join('')
          : '<option value="">（无已配置账号）</option>';
        const choices = new Map(accounts.map(a => [a.id, a.label]));
        for (const id of p.allowedAccountIds) if (!choices.has(id)) choices.set(id, id);
        const allowlist = p.mode === 'allowlist' ? `<div class="cockpit-policy-choices" role="group" aria-label="${esc(engineLabel(eng))} 允许的账号">${[...choices].map(([id,label]) => `<label class="cockpit-policy-check"><input type="checkbox" data-engine="${esc(eng)}" data-project-allow-account="${esc(id)}"${p.allowedAccountIds.includes(id) ? ' checked' : ''}${disabled}>${esc(label)}</label>`).join('') || '请先添加账号'}</div>` : '';
        return `<div class="cockpit-policy-row" data-project-policy-engine="${esc(eng)}">
          <strong>${esc(engineLabel(eng))}</strong>
          <select class="cockpit-policy-select" data-project-policy-mode="${esc(eng)}" aria-label="${esc(engineLabel(eng))} 账号策略"${disabled}>
            <option value="inherit"${p.mode === 'inherit' ? ' selected' : ''}>跟随全局池</option>
            <option value="allowlist"${p.mode === 'allowlist' ? ' selected' : ''}>账号白名单</option>
            <option value="pin"${p.mode === 'pin' ? ' selected' : ''}>固定账号</option>
          </select>
          ${p.mode === 'pin' ? `<select aria-label="固定账号" class="cockpit-policy-select" data-project-policy-account="${esc(eng)}"${disabled}>${accountOpts}</select>` : ''}
          <label class="cockpit-policy-check"><input type="checkbox" data-project-policy-block-relays="${esc(eng)}"${p.blockRelays ? ' checked' : ''}${disabled}><span>禁用中转</span></label>${allowlist}
        </div>`;
      }).join('');
      dialog.innerHTML = `<form class="cockpit-confirm-card" data-project-settings-form>
        <h2>项目设置</h2>
        <p class="cockpit-confirm-target">${esc(project?.name ?? projectId)}</p>
        <dl class="cockpit-project-facts" data-project-facts>${facts.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join('')}</dl>
        <label class="cockpit-branch-field"><span>Worktree 准备命令</span><input type="text" class="cockpit-branch-input" data-project-setup-input value="${esc(setupCommand)}" maxlength="2000" placeholder="例如：cp $AGENT_OS_PROJECT_DIR/.env .env" autocomplete="off" spellcheck="false"${disabled}></label>
        <label class="cockpit-branch-field"><span>Worktree 清理命令</span><input type="text" class="cockpit-branch-input" data-project-cleanup-input value="${esc(cleanupCommand)}" maxlength="2000" placeholder="例如：./scripts/stop-dev.sh" autocomplete="off" spellcheck="false"${disabled}></label>
        <p class="cockpit-confirm-desc">准备命令在新建或恢复 Worktree 后执行（120 秒超时），清理命令在卸载或删除 Worktree 前执行（60 秒超时）；留空则不执行。保存后立即生效，不用重启核心。</p>
        <details class="cockpit-project-policies-details" data-project-policies-details${hasCustomPolicy ? ' open' : ''}>
          <summary>账号策略（可选）</summary>
          <p class="cockpit-confirm-desc">默认所有项目共用全局账号池；可为此项目固定账号、选择白名单或禁用中转。</p>
          <div class="cockpit-policy-list">${policyRows}</div>
        </details>
        <p class="cockpit-confirm-error" data-project-settings-error role="alert"${error ? '' : ' hidden'}>${esc(error ?? '')}</p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${this.busy ? ' disabled' : ''}>取消</button>
          <button type="submit" class="btn-ink" data-project-settings-submit${disabled}>保存</button>
        </div>
      </form>`;
    } else if (this.confirmDialog.kind === 'project-remove') {
      const { projectName, loading, preview, choice, error } = this.confirmDialog;
      const stateLabel: Record<string, string> = { running: '运行中', question: '问你', review: '待验收', waiting: '等你', interrupted: '已中断', elsewhere: '在别处继续' };
      let body = '';
      let canRemove = false;
      if (loading) body = '<p class="setup-note">正在检查会话与 Worktree…</p>';
      else if (preview?.blocked && preview.reason === 'active_sessions') {
        body = `<p class="cockpit-confirm-desc">这个项目还有没结束的会话，先停止或归档它们再移除：</p><ul class="cockpit-cleanup-list" data-project-remove-sessions>${(preview.activeSessions ?? []).map(entry =>
          `<li class="cockpit-remove-item"><button type="button" class="cockpit-remove-session" data-project-remove-open="${esc(entry.workItemId)}"><span class="n">#${esc(callsign(entry.workItemId))}</span> ${esc(entry.title)}</button><span class="cockpit-remove-state">${esc(stateLabel[entry.status] ?? entry.status)}</span></li>`).join('')}</ul>`;
      } else if (preview?.blocked && preview.reason === 'external_worktree') {
        body = `<p class="cockpit-confirm-desc">外部终端正在使用这些 Worktree，关掉终端后再移除：</p><ul class="cockpit-cleanup-list" data-project-remove-external>${(preview.dirtyWorktrees ?? []).map(entry =>
          `<li class="cockpit-remove-item"><span>${esc(entry.title)}</span><code class="cockpit-path-preview-path">${esc(entry.worktree)}</code></li>`).join('')}</ul>`;
      } else if (preview?.requiresConfirmation) {
        canRemove = true;
        const changeText = (entry: NonNullable<CockpitProjectRemoveResponse['dirtyWorktrees']>[number]) =>
          [entry.dirtyFiles ? `${entry.dirtyFiles} 个未提交改动` : '', entry.unmergedCommits ? `${entry.unmergedCommits} 个未合并提交` : ''].filter(Boolean).join('、') || '有未合入改动';
        body = `<p class="cockpit-confirm-desc">这些 Worktree 里还有没合入主仓库的改动：</p>
          <ul class="cockpit-cleanup-list" data-project-remove-dirty>${(preview.dirtyWorktrees ?? []).map(entry =>
            `<li class="cockpit-remove-item"><span>${esc(entry.title)}</span><span class="cockpit-remove-state">${esc(changeText(entry))}</span></li>`).join('')}</ul>
          <div class="cockpit-remove-choices" role="radiogroup" aria-label="未合入 Worktree 的处理">
            <label class="cockpit-confirm-check"><input type="radio" name="project-remove-choice" value="unload" data-project-remove-choice${choice === 'unload' ? ' checked' : ''}${disabled}><span>冻结快照并释放磁盘后移除（推荐）</span></label>
            <label class="cockpit-confirm-check"><input type="radio" name="project-remove-choice" value="keep" data-project-remove-choice${choice === 'keep' ? ' checked' : ''}${disabled}><span>保留 Worktree 目录，只从列表隐藏</span></label>
          </div>`;
      } else if (preview) {
        canRemove = true;
        body = '<p class="cockpit-confirm-desc">只从侧栏移除，不会删除磁盘上的任何文件。历史会话保留，重新添加同一个文件夹即可恢复。</p>';
      }
      const errorHtml = `<p class="cockpit-confirm-error" data-project-remove-error role="alert"${error ? '' : ' hidden'}>${esc(error ?? '')}</p>`;
      dialog.innerHTML = `<div class="cockpit-confirm-card" data-project-remove-dialog>
        <h2>从列表移除项目？</h2>
        <p class="cockpit-confirm-target">${esc(projectName)}</p>
        ${body}
        ${errorHtml}
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${this.busy ? ' disabled' : ''}>${canRemove ? '取消' : '关闭'}</button>
          ${canRemove ? `<button type="button" class="cockpit-btn-danger" data-project-remove-confirm${disabled}>从列表移除</button>` : ''}
        </div>
      </div>`;
    } else {
      const { item, loading, preview, previewError, removeWorktree } = this.confirmDialog;
      const warnings: string[] = [];
      if (preview?.running) warnings.push('该会话正在运行，删除会立即停止执行进程。');
      else if (preview?.liveProcess) warnings.push('删除会先停止该会话在后台保持的本机进程。');
      if (preview?.externalProcess) warnings.push('检测到外部终端仍在运行该会话进程，请先关闭终端；当前不能同时清理 worktree。');
      else if (preview?.elsewhere) warnings.push('该会话已交出到外部终端，请确认对应终端已关闭。');
      if (preview && preview.childHandoffs > 0) warnings.push(`有 ${preview.childHandoffs} 个转交会话引用了此会话，它们不受影响，但来源链接将标记为已删除。`);

      let bodyHtml = '';
      if (loading) {
        bodyHtml = '<p class="setup-note">正在检查会话进程与 worktree 状态…</p>';
      } else if (previewError) {
        bodyHtml = `<p class="cockpit-confirm-warn" role="alert">未能检查 worktree 状态：${esc(previewError)}。仍可删除会话记录（不会清理 worktree）。</p>`;
      } else if (preview?.worktree) {
        const wt = preview.worktree;
        const changeBits: string[] = [];
        if (wt.dirtyFiles > 0) changeBits.push(`${wt.dirtyFiles} 个未提交改动`);
        if (wt.unmergedCommits > 0) changeBits.push(`${wt.unmergedCommits} 个未合并提交`);
        const changeHint = wt.reason
          ? wt.reason
          : changeBits.length
            ? `检测到 ${changeBits.join('、')}，默认不清理；如勾选将永久丢弃这些改动。`
            : '当前无未提交改动与未合并提交，已默认勾选一起清理。';
        const checkboxDisabled = !this.online || this.busy || preview.externalProcess || Boolean(wt.reason) ? ' disabled' : '';
        bodyHtml = `<div class="cockpit-confirm-worktree${wt.hasChanges ? ' is-warn' : ''}">
          <label class="cockpit-confirm-check">
            <input type="checkbox" data-confirm-remove-worktree${removeWorktree ? ' checked' : ''}${checkboxDisabled}>
            <span>同时清理本机 worktree${wt.branch ? ' 与分支' : ''}</span>
          </label>
          <p class="cockpit-confirm-wt-hint">${esc(changeHint)}</p>
          <code class="cockpit-confirm-wt-meta">${esc(wt.branch ? `${wt.branch} · ${wt.path}` : `分离 HEAD · ${wt.path}`)}</code>
        </div>`;
      } else if (preview?.archivedSnapshot) {
        const snap = preview.archivedSnapshot;
        if (snap.hasChanges) {
          const bits: string[] = [];
          if (snap.dirtyFiles > 0) bits.push(`${snap.dirtyFiles} 个未提交改动`);
          if (snap.unmergedCommits > 0) bits.push(`${snap.unmergedCommits} 个未合并提交`);
          bodyHtml = `<div class="cockpit-confirm-worktree is-warn" data-confirm-archived-snapshot-warn role="alert">
            <strong class="cockpit-confirm-snapshot-title">注意：包含未合入的归档快照</strong>
            <p class="cockpit-confirm-wt-hint">检测到归档快照中仍有 ${esc(bits.join('、') || '未合入改动')}，删除会话将同步清除快照且无法恢复；如需保留代码请先取消并「恢复工作区」。</p>
            <code class="cockpit-confirm-wt-meta">${esc(snap.ref)}</code>
          </div>`;
        } else {
          bodyHtml = '<p class="setup-note">工作区目录已释放，删除会话将同步清理内部快照引用。</p>';
        }
      } else {
        bodyHtml = effectiveSessionWorkspaceMode(item) === 'local'
          ? '<p class="setup-note">本地模式会话删除不会触碰项目目录。</p>'
          : '<p class="setup-note">当前没有需要清理的本机 worktree 或分支。</p>';
      }

      const warnHtml = warnings.length
        ? `<ul class="cockpit-confirm-warnings">${warnings.map(line => `<li>${esc(line)}</li>`).join('')}</ul>`
        : '';

      dialog.innerHTML = `<div class="cockpit-confirm-card">
        <h2>删除会话？</h2>
        <p class="cockpit-confirm-target"><span class="n">#${esc(callsign(item.workItem.id))}</span> ${esc(item.workItem.title)}</p>
        ${warnHtml}
        ${bodyHtml}
        <p class="cockpit-confirm-foot">不会删除 ~/.claude、~/.codex 或 Antigravity 家目录中的原始会话历史；删除后将不再计入介入统计。</p>
        <div class="cockpit-confirm-actions">
          <button type="button" class="btn-line" data-confirm-cancel${disabled}>取消</button>
          <button type="button" class="cockpit-btn-danger" data-confirm-delete${loading || !this.online || this.busy ? ' disabled' : ''}>确认删除</button>
        </div>
      </div>`;
    }

    if (!dialog.open && !dialog.hasAttribute('open')) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
  }

  private async archiveSession(workItemId: string, archived: boolean): Promise<void> {
    if (!archived) {
      await this.action(async () => {
        await this.client.archiveCockpitSession(workItemId, false);
      });
      return;
    }
    await this.runGuardedLifecycleAction(workItemId, '归档会话', async stop => {
      const result = await this.client.archiveCockpitSession(workItemId, true, stop ? { stopActiveDelegations: true } : undefined);
      if (this.selected === workItemId) {
        this.resetWorkbench();
        this.selected = undefined;
        this.diff = undefined;
        this.diffRound = undefined;
        this.logKey = '';
        this.formKey = '';
      }
      if (result?.worktreeSkippedReason) {
        this.worktreeNotice = {
          workItemId,
          text: `会话已归档，但未卸载 Worktree：${result.worktreeSkippedReason}`,
          global: true,
        };
      }
    });
  }

  private async unloadWorktree(workItemId: string): Promise<void> {
    const run = async () => {
      await this.runGuardedLifecycleAction(workItemId, '卸载工作区', async stop => {
        const result = await this.client.unloadSessionWorktree(workItemId, stop ? { stopActiveDelegations: true } : undefined);
        if (result?.skippedReason) {
          this.worktreeNotice = {
            workItemId,
            text: `未卸载 Worktree：${result.skippedReason}`,
            global: this.selected !== workItemId,
          };
        }
      });
    };
    if (workItemId === this.selected && dirtyFileTabs(this.workbench).length > 0) {
      this.guardWorkbenchUnsaved(() => { void run(); }, {
        desc: '卸载当前工作区前是否保存以下文件的修改？',
        saveLabel: '保存并继续',
        discardChanges: true,
      });
      return;
    }
    await run();
  }

  private async rehydrateWorktree(workItemId: string): Promise<void> {
    await this.action(async () => {
      await this.client.rehydrateSessionWorktree(workItemId);
    });
  }

  private async pinWorktree(workItemId: string, pinned: boolean): Promise<void> {
    await this.action(async () => {
      await this.client.pinSessionWorktree(workItemId, pinned);
    });
  }

  private openCreateBranchDialog(item: CockpitItem): void {
    this.confirmDialog = {
      kind: 'create-branch',
      item,
      name: suggestWorktreeBranchName(item.workItem.title, item.workItem.id),
    };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
    const input = this.root.querySelector<HTMLInputElement>('[data-branch-name-input]');
    input?.focus();
    input?.select?.();
  }

  private openDiscardSnapshotConfirm(item: CockpitItem): void {
    this.confirmDialog = { kind: 'discard-snapshot', item };
    this.confirmDialogKey = '';
    this.renderConfirmDialog();
  }

  private async applyWorktree(item: CockpitItem): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.render();
    try {
      const result = await this.client.applySessionWorktree(item.workItem.id);
      if (result.conflict) {
        this.confirmDialog = {
          kind: 'apply-conflict',
          item,
          files: result.files ?? [],
          message: result.message ?? '与主仓库当前改动存在冲突，未改动主仓库；建议先「创建分支」后在终端合并',
        };
        this.confirmDialogKey = '';
      } else if (!result.applied) {
        this.worktreeNotice = { workItemId: item.workItem.id, text: result.reason ?? '当前没有可应用的改动' };
      } else {
        this.worktreeNotice = {
          workItemId: item.workItem.id,
          text: `已将 ${result.files.length} 个文件的改动应用回主仓库工作区（保持未提交状态）`,
        };
        await this.refresh();
      }
    } catch (error) {
      this.error = (error as Error).message;
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async submitCreateBranch(): Promise<void> {
    if (this.busy || this.confirmDialog?.kind !== 'create-branch') return;
    const { item } = this.confirmDialog;
    const input = this.root.querySelector<HTMLInputElement>('[data-branch-name-input]');
    const rawName = input?.value ?? this.confirmDialog.name;
    const branchName = rawName.trim();
    this.confirmDialog = { ...this.confirmDialog, name: rawName, error: undefined };
    if (!branchName) {
      this.confirmDialog = { ...this.confirmDialog, name: rawName, error: '请输入分支名称' };
      this.confirmDialogKey = '';
      this.renderConfirmDialog();
      return;
    }
    this.busy = true;
    this.error = '';
    this.render();
    try {
      const result = await this.client.createSessionWorktreeBranch(item.workItem.id, branchName);
      this.closeConfirmDialog();
      this.worktreeNotice = {
        workItemId: item.workItem.id,
        text: result.wipCommitCreated
          ? `已创建分支 ${result.branch}（已自动封装顶部 WIP 提交）`
          : `已创建分支 ${result.branch}`,
      };
      await this.refresh();
    } catch (error) {
      if (this.confirmDialog?.kind === 'create-branch') {
        this.confirmDialog = { ...this.confirmDialog, name: rawName, error: (error as Error).message };
        this.confirmDialogKey = '';
      } else {
        this.error = (error as Error).message;
      }
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async discardArchivedSnapshot(workItemId: string): Promise<void> {
    await this.action(async () => {
      await this.client.discardSessionArchivedSnapshot(workItemId);
      this.worktreeNotice = { workItemId, text: '已丢弃未合入的归档快照' };
    });
  }

  private async deleteSession(workItemId: string, removeWorktree: boolean): Promise<void> {
    await this.runGuardedLifecycleAction(workItemId, '删除会话', async stop => {
      await this.client.deleteCockpitSession(workItemId, removeWorktree, stop ? { stopActiveDelegations: true } : undefined);
      this.sessionLogDomCache.delete(workItemId);
      this.drafts.delete(workItemId);
      this.switchTargets.delete(workItemId);
      this.attachments.clear(workItemId);
      this.pendingTerminalEscapes.delete(workItemId);
      this.expandedUserMsgs.delete(workItemId);
      this.expandedDiffCards.delete(workItemId);
      this.showAllDiffCards.delete(workItemId);
      this.expandedGoalContRounds.delete(workItemId);
      this.goalExpanded.delete(workItemId);
      this.goalEditing.delete(workItemId);
      this.goalBudgetDrafts.delete(workItemId);
      this.goalConfirmAgyClear.delete(workItemId);
      this.goalNotices.delete(workItemId);
      this.goalBusy.delete(workItemId);
      this.sessionGoalArmed.delete(workItemId);
      this.sessionDraftRev.delete(workItemId);
      const prefix = `${workItemId}:`;
      for (const key of this.runningRoundStartMs.keys()) if (key.startsWith(prefix)) this.runningRoundStartMs.delete(key);
      for (const set of [this.manualOpenTurns, this.manualClosedTurns, this.previouslyRunningTurns]) {
        for (const key of set) if (key.startsWith(prefix)) set.delete(key);
      }
      let removedDismissed = false;
      for (const key of this.dismissedSystemEvents) {
        if (key.startsWith(prefix)) { this.dismissedSystemEvents.delete(key); removedDismissed = true; }
      }
      if (removedDismissed) this.saveDismissedSystemEvents();
      if (this.selected === workItemId) {
        this.resetWorkbench();
        this.selected = undefined;
        this.diff = undefined;
        this.diffRound = undefined;
        this.failedFileImages.clear();
        this.logKey = '';
        this.formKey = '';
      }
    });
  }

  // ===== 技能管理视图与 `/` 补全控制器桥接 =====

  private openSkillsView(tab?: SkillsViewTab, focusSkillName?: string, focusSkillId?: string): void {
    this.activeView = 'skills';
    this.railPopover = null;
    this.modelEffortPopover = null;
    this.permissionPopover = null;
    this.serviceTierPopover = null;
    this.agentPopoverOpen = false;
    this.collabPopoverScope = null;
    this.closeContextMenu();
    this.closeProjectMenu();
    this.slashCtrl.close();
    this.renderRailState();
    if (this.skillsCtrl) {
      this.skillsCtrl.open(tab, focusSkillName, focusSkillId);
    } else {
      const host = this.getShellRefs()?.skillsHost ?? this.root.querySelector<HTMLElement>('[data-cockpit-skills-host]');
      if (host && !host.innerHTML) host.innerHTML = '<div class="cockpit-new"><p class="setup-note">正在加载技能管理…</p></div>';
      void this.ensureSkillsCtrl().then(ctrl => {
        if (!this.lifetime.signal.aborted && this.activeView === 'skills') {
          ctrl.open(tab, focusSkillName, focusSkillId);
        }
      });
    }
  }

  private openEnginesView(engine?: CockpitEngineId): void {
    this.activeView = 'engines';
    this.railPopover = null;
    this.modelEffortPopover = null;
    this.permissionPopover = null;
    this.serviceTierPopover = null;
    this.agentPopoverOpen = false;
    this.collabPopoverScope = null;
    this.closeContextMenu();
    this.closeProjectMenu();
    this.slashCtrl.close();
    this.renderRailState();
    this.maybeLazyRefreshEngines();
    if (this.enginesCtrl) {
      void this.enginesCtrl.open(engine);
    } else {
      const host = this.getShellRefs()?.enginesHost ?? this.root.querySelector<HTMLElement>('[data-cockpit-engines-host]');
      if (host && !host.innerHTML) host.innerHTML = '<div class="cockpit-new"><p class="setup-note">正在加载引擎与账号管理…</p></div>';
      void this.ensureEnginesCtrl().then(ctrl => {
        if (!this.lifetime.signal.aborted && this.activeView === 'engines') {
          void ctrl.open(engine);
        }
      });
    }
  }

  private async switchSessionAccount(stageId: string, accountId: string, pinToSession: boolean): Promise<void> {
    if (!this.online || !accountId) return;
    const prevAccountId = this.current?.workItem.accountId ?? this.current?.session.account?.id;
    await this.action(async () => {
      const res = await this.client.switchCockpitSessionAccount(stageId, { accountId, pinToSession });
      const label = res.account?.label
        ?? this.data?.engines?.flatMap(e => e.accountsPreview ?? []).find(acc => acc.id === accountId)?.label
        ?? accountId;
      const sameAccount = prevAccountId === accountId && !res.retiredActive;
      const modeMsg = sameAccount
        ? (pinToSession ? `已锁定本会话账号为「${label}」（不参与自动轮换）` : `已取消本会话账号锁定（当前使用「${label}」）`)
        : res.retiredActive
          ? `已切换到「${label}」，下一条消息将在原对话内以新账号自动继续`
          : `已切换到「${label}」，当前轮结束后将在原对话内自动衔接新账号`;
      if (this.current) {
        this.worktreeNotice = { workItemId: this.current.workItem.id, text: modeMsg };
      }
    });
  }

  private closeCompetingPopovers(): void {
    const hadCompeting = Boolean(
      this.modelEffortPopover
      || this.permissionPopover
      || this.serviceTierPopover
      || this.agentPopoverOpen
      || this.projectPopoverOpen
      || this.newCustomModelOpen
      || this.headerCustomModel.open
      || this.railPopover
      || this.collabPopoverScope
      || this.composerAddPopover,
    );
    if (!hadCompeting) return;
    const prevCollabScope = this.collabPopoverScope;
    this.modelEffortPopover = null;
    this.permissionPopover = null;
    this.serviceTierPopover = null;
    this.agentPopoverOpen = false;
    this.projectPopoverOpen = false;
    this.newCustomModelOpen = false;
    this.headerCustomModel.open = false;
    this.railPopover = null;
    this.collabPopoverScope = null;
    this.collabFocusedReviewerSlot = null;
    this.composerAddPopover = null;
    this.closeHandoffPalette(false);
    if (prevCollabScope === 'new') this.syncNewCollabControl();
    else if (prevCollabScope === 'session' && this.current) {
      const collabSlot = this.root.querySelector<HTMLElement>('[data-session-collab]');
      if (collabSlot) this.renderSessionCollabControl(this.current, collabSlot);
    }
    for (const el of this.root.querySelectorAll<HTMLElement>('[data-me-popover], [data-permission-popover], [data-service-tier-popover], [data-agent-popover], [data-project-popover], [data-rail-popover], [data-composer-add-popover], [data-handoff-palette-host]')) {
      el.hidden = true;
    }
    for (const btn of this.root.querySelectorAll<HTMLElement>('[data-model-toggle], [data-permission-toggle], [data-service-tier-toggle], [data-agent-toggle], [data-project-pick-toggle], [data-rail-popover-toggle], [data-composer-add-toggle], [data-session-switch-toggle]')) {
      btn.classList.remove('is-open');
      if (btn.hasAttribute('aria-expanded')) btn.setAttribute('aria-expanded', 'false');
    }
    for (const wrap of this.root.querySelectorAll<HTMLElement>('[data-new-project-wrap], [data-new-agent-wrap], [data-new-permission-wrap], [data-new-service-tier-wrap], [data-new-model-wrap], [data-session-compose-controls], [data-composer-add-wrap], [data-session-switch], [data-handoff-palette-host]')) {
      delete wrap.dataset.projectKey;
      delete wrap.dataset.agentKey;
      delete wrap.dataset.permissionKey;
      delete wrap.dataset.serviceTierKey;
      delete wrap.dataset.modelKey;
      delete wrap.dataset.controlsKey;
      delete wrap.dataset.addKey;
      delete wrap.dataset.switchKey;
      delete wrap.dataset.paletteKey;
    }
  }

  private slashLiveCapabilities(scope: 'new' | 'session'): SlashCapabilities {
    if (scope === 'new') {
      const agent = this.data?.agents.find(candidate => candidate.id === this.newAgent);
      const engine = ((agent?.engine === 'codex' || agent?.engine === 'agy' || agent?.engine === 'claude-code') ? agent.engine : 'claude-code') as SkillEngine;
      const modelOptions = effectiveAgentModels(agent, this.newModel);
      const effortMeta = resolveModelEffortMeta(modelOptions, this.newModel, this.newEffort);
      const canEdit = this.online && !this.busy && Boolean(this.data?.available && this.data.agents.length);
      return {
        agentId: this.newAgent,
        engine,
        stageId: undefined,
        attempt: undefined,
        workItemId: undefined,
        projectId: this.newProject()?.id,
        running: false,
        canEditModel: canEdit,
        canEditEffort: canEdit && effortMeta.supported.length > 1,
        canEditPermission: canEdit,
        allowCustomModel: agent?.allowCustomModel ?? engine !== 'agy',
        modelDisabledReason: canEdit ? undefined : '当前暂不可切换模型',
        effortDisabledReason: effortMeta.supported.length <= 1 ? '当前模型不支持调节思考强度' : undefined,
        selectedModel: this.newModel,
        modelOptions,
        effortLevels: effortMeta.supported,
        activeEffort: effortMeta.active,
        defaultEffort: effortMeta.defaultEffort,
        selectedPermissionMode: coercePermissionMode(this.newPermissionMode),
        appliesNextTurn: engine === 'codex',
      };
    }
    const item = this.current;
    const agentId = item ? (item.stage.agentId ?? item.workItem.requestedAgents?.develop ?? '') : '';
    const agent = this.data?.agents.find(candidate => candidate.id === agentId);
    const engine = ((agent?.engine === 'codex' || agent?.engine === 'agy' || agent?.engine === 'claude-code') ? agent.engine : 'claude-code') as SkillEngine;
    const modelOptions = sessionModelOptions(item?.session.model, agent);
    const selectedModel = item?.session.model?.requested?.trim() || 'default';
    const effortMeta = resolveModelEffortMeta(modelOptions, selectedModel, item?.session.effort?.requested, item?.session.effort);
    const canEditBase = Boolean(item && this.canEditSessionControls(item));
    const canEditModel = canEditBase && Boolean(item?.session.model?.switchable);
    const canEditEffort = canEditBase && effortMeta.supported.length > 1 && item?.session.effort?.switchable !== false;
    const modelDisabledReason = !canEditModel
      ? (engine === 'agy' && !item?.session.model?.switchable
        ? '当前 Antigravity 会话未报告可切换模型'
        : item?.session.state === 'accepted'
          ? '会话已验收结束'
          : '当前状态暂不可切换模型')
      : undefined;
    const effortDisabledReason = !canEditEffort
      ? (effortMeta.supported.length <= 1 ? '当前模型不支持调节思考强度' : '当前状态暂不可调节思考强度')
      : undefined;
    return {
      agentId,
      engine,
      stageId: item?.stage.id,
      attempt: item?.stage.attempts,
      workItemId: item?.workItem.id,
      projectId: item?.workItem.projectId ?? this.data?.project?.id,
      running: item?.session.state === 'running',
      canEditModel,
      canEditEffort,
      canEditPermission: canEditBase,
      allowCustomModel: agent?.allowCustomModel ?? engine !== 'agy',
      modelDisabledReason,
      effortDisabledReason,
      selectedModel,
      modelOptions,
      effortLevels: effortMeta.supported,
      activeEffort: effortMeta.active,
      defaultEffort: effortMeta.defaultEffort,
      selectedPermissionMode: coercePermissionMode(item?.session.permissionMode),
      appliesNextTurn: Boolean(item?.session.effort?.appliesNextTurn || item?.session.model?.appliesNextTurn || engine === 'codex'),
    };
  }
}
