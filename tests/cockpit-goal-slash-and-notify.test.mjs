import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalSkillCatalog } from '../src/task-center/session-skills.ts';
import {
  extractMatchedSkills,
  parseLeadingGoalCommand,
  parseLeadingNativeCommand,
  segmentTextWithSkills,
} from '../desktop/src/slash.ts';
import {
  applySessionStreamPatch,
  formatGoalElapsed,
  formatGoalTokenProgress,
  goalStatusLabel,
  parseTokenBudgetInput,
} from '../desktop/src/cockpit.ts';
import { cockpitNotificationCandidate } from '../desktop/src/notifications.ts';

test('LocalSkillCatalog exposes /goal in both new and session scopes for all 3 engines', () => {
  const catalog = new LocalSkillCatalog('/tmp/nonexistent-goal-skills-data', { env: { HOME: '/tmp/nonexistent-home', CLAUDE_CONFIG_DIR: '/tmp/nonexistent-claude', CODEX_HOME: '/tmp/nonexistent-codex' } });
  for (const engine of ['codex', 'claude-code', 'agy']) {
    const newCmds = catalog.commandsForEngine(engine, 'new');
    const sessCmds = catalog.commandsForEngine(engine, 'session');
    const goalNew = newCmds.find(c => c.name === 'goal');
    const goalSess = sessCmds.find(c => c.name === 'goal');
    assert.ok(goalNew, `${engine} new scope should include /goal`);
    assert.ok(goalSess, `${engine} session scope should include /goal`);
    assert.equal(goalNew.requiresActiveSession, false);
    assert.equal(goalSess.blockedWhileRunning, false);
    if (engine === 'codex') assert.match(goalSess.argumentHint ?? '', /pause/);
    else assert.doesNotMatch(goalSess.argumentHint ?? '', /pause/);
  }
});

test('parseLeadingGoalCommand is strictly line-start exclusive and avoids /skill collision (#29750)', () => {
  assert.deepEqual(parseLeadingGoalCommand('/goal'), { action: 'inspect' });
  assert.deepEqual(parseLeadingGoalCommand('   /GOAL   '), { action: 'inspect' });
  assert.deepEqual(parseLeadingGoalCommand('/goal clear'), { action: 'clear' });
  assert.deepEqual(parseLeadingGoalCommand('/goal stop'), { action: 'clear' });
  assert.deepEqual(parseLeadingGoalCommand('/goal cancel'), { action: 'clear' });
  assert.deepEqual(parseLeadingGoalCommand('/goal off'), { action: 'clear' });
  assert.deepEqual(parseLeadingGoalCommand('/goal pause'), { action: 'pause' });
  assert.deepEqual(parseLeadingGoalCommand('/goal resume'), { action: 'resume' });
  assert.deepEqual(parseLeadingGoalCommand('/goal 排查性能瓶颈\n含第二行'), { action: 'set', objective: '排查性能瓶颈\n含第二行' });

  // Mid-line or prefixed tokens must NOT match
  assert.equal(parseLeadingGoalCommand('请先看一下 /goal clear'), undefined);
  assert.equal(parseLeadingGoalCommand('/goal-helper foo'), undefined);
  assert.equal(parseLeadingGoalCommand('/goals list'), undefined);

  // Leading /goal must skip skill extraction even if a skill named `goal` or `tdd` exists
  const skills = [
    { id: 's1', name: 'goal', description: 'custom goal skill', scope: 'user', originPath: '/a', resolvedPath: '/a', entryFilePath: '/a/SKILL.md' },
    { id: 's2', name: 'tdd', description: 'tdd skill', scope: 'user', originPath: '/b', resolvedPath: '/b', entryFilePath: '/b/SKILL.md' },
  ];
  assert.deepEqual(extractMatchedSkills('/goal 用 /tdd 跑完所有测试', skills), []);
  assert.deepEqual(segmentTextWithSkills('/goal 用 /tdd 跑完所有测试', skills).map(s => s.kind), ['text']);

  // Non-leading `/tdd` still matches normally
  assert.deepEqual(extractMatchedSkills('请用 /tdd 补测', skills).map(s => s.name), ['tdd']);

  // parseLeadingNativeCommand never hijacks /goal into generic runStageCommand
  assert.equal(parseLeadingNativeCommand('/goal clear', [{
    name: 'goal', label: '目标模式', description: '', category: 'engine_native',
    requiresActiveSession: false, blockedWhileRunning: false, isMaintenanceCommand: false, probeVerified: true,
  }]), undefined);
});

test('Goal Mode pure formatting helpers & applySessionStreamPatch goal update/clear', () => {
  assert.equal(goalStatusLabel('active'), '进行中的目标');
  assert.equal(goalStatusLabel('budgetLimited'), '预算已用尽');
  assert.equal(goalStatusLabel('usageLimited'), '额度受限暂停');
  assert.equal(goalStatusLabel('cancelling'), '正在解除目标…');

  const now = Date.parse('2026-12-03T10:05:09.000Z');
  assert.equal(formatGoalElapsed({ startedAt: '2026-12-03T10:05:09.000Z', updatedAt: '2026-12-03T10:05:09.000Z', status: 'active' }, now), '0s');
  assert.equal(formatGoalElapsed({ startedAt: '2026-12-03T10:02:00.000Z', updatedAt: '2026-12-03T10:05:09.000Z', status: 'active' }, now), '3m 09s');
  assert.equal(formatGoalElapsed({ startedAt: '2026-12-03T08:00:00.000Z', updatedAt: '2026-12-03T09:05:00.000Z', status: 'paused', timeUsedSeconds: 3900 }, now), '1h 05m');

  assert.equal(formatGoalTokenProgress({ tokensUsed: 12400, tokenBudget: 200000 }), '12.4k / 200k tokens');
  assert.equal(formatGoalTokenProgress({ tokensUsed: 0, tokenBudget: 500000 }), '0 / 500k tokens');
  assert.equal(formatGoalTokenProgress({ tokensUsed: 0, tokenBudget: null }), undefined);

  assert.equal(parseTokenBudgetInput('200k'), 200_000);
  assert.equal(parseTokenBudgetInput('1.5M'), 1_500_000);
  assert.equal(parseTokenBudgetInput('50,000'), 50_000);
  assert.equal(parseTokenBudgetInput('  '), null);
  assert.equal(parseTokenBudgetInput('-100'), undefined);
  assert.equal(parseTokenBudgetInput('abc'), undefined);

  const baseItem = {
    workItem: { id: 'wi-1', projectId: 'p1', template: 'session', title: 'T', goal: 'G', status: 'running', createdAt: '', updatedAt: '' },
    stage: { id: 'st-1', workItemId: 'wi-1', seq: 0, stageKey: 'session', capability: 'develop', status: 'claimed', attempts: 1, updatedAt: '' },
    session: {
      stageId: 'st-1', attempt: 1, state: 'running', rounds: [{ number: 1, inputs: [], steps: [], state: 'running' }],
      pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals: [],
    },
  };
  const goalObj = {
    objective: '排查性能', status: 'active', startedAt: '2026-12-03T10:00:00Z', updatedAt: '2026-12-03T10:00:00Z',
    source: 'user', capabilities: { supported: true, canPauseResume: true, canEdit: true, supportsTokenBudget: true, stateSync: 'native' },
  };
  const patched = applySessionStreamPatch(baseItem, {
    revision: 1, attempt: 1, state: 'running',
    round: { number: 1, inputs: [], steps: [], state: 'running' },
    totalRounds: 1, pendingInputs: [], approvals: [],
    goal: goalObj,
  });
  assert.equal(patched?.session.goal?.objective, '排查性能');

  const cleared = applySessionStreamPatch(patched, {
    revision: 2, attempt: 1, state: 'review',
    round: { number: 1, inputs: [], steps: [], state: 'review' },
    totalRounds: 1, pendingInputs: [], approvals: [],
    goal: null,
  });
  assert.equal(cleared?.session.goal, undefined);
});

test('cockpitNotificationCandidate emits goal_attention, goal_complete, goal_long_run and suppresses premature review while goal active', () => {
  const makeItem = (state, goal, approvals = []) => ({
    workItem: { id: 'abcdef12-3456', projectId: 'p1', template: 'session', title: 'Goal Task', goal: 'G', status: 'running', createdAt: '', updatedAt: '' },
    stage: { id: 'st-1', workItemId: 'abcdef12-3456', seq: 0, stageKey: 'session', capability: 'develop', status: 'claimed', attempts: 1, updatedAt: '' },
    session: {
      stageId: 'st-1', attempt: 1, state,
      rounds: [{ number: 1, inputs: [], steps: [], state, conclusion: '阶段性结论' }],
      pendingInputs: [], permissionMode: 'auto', canAccept: false, approvals,
      ...(goal ? { goal } : {}),
    },
  });
  const baseGoal = {
    objective: '优化启动速度', startedAt: '2026-12-03T10:00:00Z', updatedAt: '2026-12-03T10:05:00Z', source: 'user',
    capabilities: { supported: true, canPauseResume: true, canEdit: true, supportsTokenBudget: true, stateSync: 'native' },
  };

  // Active goal without approval/reminder suppresses premature review notification between autonomous turns
  assert.equal(cockpitNotificationCandidate(makeItem('review', { ...baseGoal, status: 'active' }), 'Codex'), undefined);

  // Pending approval still wins over active goal
  const approvalNotif = cockpitNotificationCandidate(
    makeItem('running', { ...baseGoal, status: 'active' }, [{ id: 'a1', tool: 'Bash', detail: 'rm -rf', at: '', status: 'pending' }]),
    'Codex',
  );
  assert.equal(approvalNotif?.kind, 'approval');

  // budgetLimited -> goal_attention
  const budgetNotif = cockpitNotificationCandidate(makeItem('review', { ...baseGoal, status: 'budgetLimited' }), 'Codex');
  assert.equal(budgetNotif?.kind, 'goal_attention');
  assert.match(budgetNotif?.title ?? '', /预算已用尽/);

  // usageLimited -> goal_attention
  const usageNotif = cockpitNotificationCandidate(makeItem('interrupted', { ...baseGoal, status: 'usageLimited', statusDetail: 'HTTP 429' }), 'Claude');
  assert.equal(usageNotif?.kind, 'goal_attention');
  assert.match(usageNotif?.body ?? '', /429/);

  // complete -> goal_complete
  const doneNotif = cockpitNotificationCandidate(makeItem('review', { ...baseGoal, status: 'complete' }), 'Codex');
  assert.equal(doneNotif?.kind, 'goal_complete');
  assert.match(doneNotif?.title ?? '', /目标已完成/);

  // active + longRunRemindedAt -> goal_long_run
  const longNotif = cockpitNotificationCandidate(
    makeItem('running', { ...baseGoal, status: 'active', longRunRemindedAt: '2026-12-03T11:00:00Z' }),
    'Claude',
  );
  assert.equal(longNotif?.kind, 'goal_long_run');
  assert.match(longNotif?.title ?? '', /长时间运行/);

  // Completed goal MUST NOT suppress subsequent normal rounds (question/interrupted/later waiting or review)
  const questionAfterComplete = cockpitNotificationCandidate(makeItem('question', { ...baseGoal, status: 'complete' }), 'Codex');
  assert.equal(questionAfterComplete?.kind, 'question');

  const laterNormalItem = makeItem('waiting', { ...baseGoal, status: 'complete' });
  laterNormalItem.session.rounds.push({
    number: 2,
    inputs: [{ seq: 2, text: '下一步改一下文案', at: '2026-12-03T10:10:00Z', delivered: true }],
    steps: [],
    state: 'waiting',
    conclusion: '文案改好了',
  });
  const laterNotif = cockpitNotificationCandidate(laterNormalItem, 'Codex');
  assert.equal(laterNotif?.kind, 'waiting');

  // Second goal completion on same thread with newer updatedAt gets a distinct notification key
  const secondDone = cockpitNotificationCandidate(
    makeItem('review', { ...baseGoal, status: 'complete', updatedAt: '2026-12-03T10:20:00Z' }),
    'Codex',
  );
  assert.equal(secondDone?.kind, 'goal_complete');
  assert.notEqual(secondDone?.key, doneNotif?.key);
});
