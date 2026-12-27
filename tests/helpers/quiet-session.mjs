import { CockpitApp } from '../../desktop/src/ui/cockpit.ts';
import { CoreClient } from '../../desktop/src/api.ts';
import { applySessionStreamPatch } from '../../desktop/src/cockpit.ts';
import { delegationTabId, diffTabId, upsertWorkbenchTab } from '../../desktop/src/workbench.ts';

export function replayData(count = 10) {
  const at = new Date(Date.now() - 122000).toISOString();
  const project = { id: 'p', name: 'Armil', workspaceDir: '/demo/Armil', pathExists: true, isGitRepo: true };
  const agents = [{ id: 'claude', engine: 'claude-code', name: 'Claude' }, { id: 'codex', engine: 'codex', name: 'Codex' }];
  const rounds = prefix => Array.from({ length: count }, (_, i) => {
    const number = i + 1;
    return {
      number, state: number === count ? 'running' : 'review',
      inputs: [{ seq: number, text: '唤醒后偶尔连不上核心，请检查重连逻辑。', at, delivered: true }],
      steps: [
        { kind: 'read', name: 'Read', input: { file_path: 'src/client.ts' } },
        { kind: 'read', name: 'Read', input: { file_path: 'src/reconnect.ts' } },
        { kind: 'text', name: 'text', text: '找到原因了。旧连接的关闭事件晚了一步，**清掉了新连接的重试计时器**。' },
        { kind: 'edit', name: 'Edit', input: { file_path: 'src/client.ts' } },
        { kind: 'edit', name: 'Edit', input: { file_path: 'tests/reconnect.test.ts' } },
        { kind: 'text', name: 'text', text: '现在只有当前连接能清理自己的计时器。回归用例覆盖连续唤醒和旧连接延迟关闭。' },
      ].map((step, j) => ({ ...step, id: prefix + number + '-' + j, status: 'ok' })),
    };
  });
  const item = (id, agentId) => ({
    workItem: { id, projectId: 'p', title: '唤醒后自动重连', template: 'session', status: 'running', createdAt: at, updatedAt: at },
    stage: { id: 's-' + id, workItemId: id, stageKey: 'session', agentId, attempts: 1, status: 'claimed', updatedAt: at },
    session: { stageId: 's-' + id, attempt: 1, state: 'running', permissionMode: 'auto', canAccept: false,
      approvals: [], pendingInputs: [], worktree: project.workspaceDir, totalRounds: count, rounds: rounds(id) },
  });
  const main = item('main', 'claude'), child = item('child', 'codex');
  const delegation = {
    id: 'd1', parentWorkItemId: 'main', parentStageId: 's-main', parentAttempt: 1, parentRoundNumber: count,
    chainId: 'chain', chainSeq: 1, depth: 1, childWorkItemId: 'child', childStageId: 's-child',
    targetAgentId: 'codex', targetEngine: 'codex', effectivePermissionMode: 'auto', mode: 'readonly',
    title: '复核重连逻辑', instruction: '检查旧连接回调是否会影响新连接。', continuedFromRun: 0,
    status: 'running', deliveredToParent: false, changedFilesCount: 0, consecutiveFailures: 0,
    clientRequestId: 'request', createdAt: at, startedAt: at,
    task: { route: { id: 'r', agentId: 'codex', name: 'Codex', engine: 'codex', tier: 1, model: 'default' },
      revision: 2, runNo: 1, attemptNo: 1, minProtection: 1, owner: 'agent', locks: {}, origin: 'auto', recoveries: 0, startedCount: 1 },
  };
  main.session.collaboration = { policy: { version: 3, enabled: true, processEnabled: true, revision: 1, maxDelegationsPerChain: 6,
    maxParallelReadonly: 3, maxDepth: 1, longRunRemindMinutes: 30, strategy: 'auto' }, envReady: true,
    activeChainId: 'chain', activeChainUsed: 1, activeChainLimit: 6, waitingForDelegations: true,
    autoResumePaused: false, pendingApprovals: [], delegations: [delegation] };
  main.workItem.collaboration = main.session.collaboration.policy;
  const snapshot = { available: true, sessionStream: false, agents, project, projects: [project], items: [main],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 } };
  return { snapshot, main, child, delegation };
}

export function tailPatch(item, value, revision) {
  const round = item.session.rounds.at(-1), last = round.steps.at(-1);
  return { revision, attempt: item.stage.attempts, state: 'running', totalRounds: round.number,
    pendingInputs: [], approvals: item.session.approvals, round: { ...round, steps: round.steps.map(step => ({
      id: step.id, same: true, ...(step === last ? { textAppend: { at: last.text.length, value } }
        : step.text !== undefined ? { keepText: true } : {}), ...(step.output !== undefined ? { keepOutput: true } : {}),
    })) } };
}

export async function mountReplay(root, data, timing = {}) {
  const { snapshot, child, delegation } = data;
  const client = new CoreClient('https://replay.invalid', '');
  const app = new CockpitApp(client, root, () => {}, undefined, snapshot, undefined, undefined, { pollIntervalMs: 60000, ...timing });
  await app.start();
  app.focusTask('main');
  const open = tab => app.setWorkbenchState(upsertWorkbenchTab(app.workbench, tab));
  const showChild = () => open({ kind: 'delegation', id: delegationTabId(delegation.id), delegationId: delegation.id,
    childWorkItemId: child.workItem.id, childStageId: child.stage.id, parentWorkItemId: 'main', title: delegation.title,
    targetAgentId: 'codex', targetEngine: 'codex', mode: 'readonly', page: 'conversation', detailRevision: delegation.task?.revision, delegation, item: child, loading: false });
  const showDiff = (value = '2', patch) => open({ kind: 'diff', id: diffTabId(), expanded: false, loading: false, response: {
    rounds: [], current: { scope: 'total', tree: 'same', files: [{ path: 'src/client.ts', status: 'M', additions: 1, deletions: 1 }],
      selectedFile: 'src/client.ts', patch: patch ?? '--- a/src/client.ts\n+++ b/src/client.ts\n@@ -1 +1 @@\n-let a = 1\n+let a = ' + value + '\n', truncated: false },
  } });
  let revision = 0;
  function feed(value, side = 'main', changes = {}) {
    const extend = item => {
      const next = applySessionStreamPatch(item, { ...tailPatch(item, value, ++revision), ...changes });
      if (!next) throw Error('补丁与基线失配');
      return next;
    };
    if (side === 'child') app.updateDelegationTab(delegation.id, tab => ({ ...tab, item: extend(tab.item) }), { deferRender: true });
    else app.replaceSessionItem(extend(app.current), { deferRender: true, source: 'stream_patch' });
  }
  return { app, client, showChild, showDiff, feed };
}

export function offlineFetch(snapshot) {
  return async url => {
    const path = new URL(url).pathname;
    if (path.endsWith('/events') || path.endsWith('/stream')) return new Response(new ReadableStream({}), { headers: { 'content-type': 'text/event-stream' } });
    if (path.endsWith('/snapshot')) return Response.json({ seq: 0, workItems: [] });
    if (path.endsWith('/cockpit')) return Response.json(snapshot);
    if (path.endsWith('/health')) return Response.json({ ok: true, runtime: { coreVersion: '1.2.0', schemaVersion: 74,
      buildCommit: '51327cc', managedBy: 'manual', pid: 1 }, capabilities: { collaborationV3: true, collaborationV5: true } });
    if (path.includes('/cockpit/skills')) return Response.json({ engines: {}, skills: [], diagnostics: [] });
    if (path.includes('/cockpit/engines')) return Response.json({ engines: [] });
    if (path.endsWith('/routes')) return Response.json({ routes: [] });
    if (path.endsWith('/slash-catalog')) return Response.json({ engine: 'claude-code', skills: [], commands: [], catalogVersion: 'v1' });
    return Response.json({});
  };
}
