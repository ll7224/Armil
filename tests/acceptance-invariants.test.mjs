import test from 'node:test';
import assert from 'node:assert/strict';
import { checkClaims, checkNotifications, checkOperations } from '../scripts/acceptance/invariants.ts';

const T0 = Date.parse('2026-10-24T08:00:00Z');
const at = ms => new Date(T0 + ms).toISOString();
const claim = (seq, ms, stage) => ({ seq, createdAt: at(ms), stage: { id: 's1', ...stage } });

test('认领：中断后释放再认领、重启后同一尝试换持有者都是正常接续', () => {
  const events = [
    claim(1, 0, { status: 'claimed', owner: 'core-a', attempts: 1, leaseExpiresAt: T0 + 90_000 }),
    // 核心重启后接回仍在运行的容器：同一尝试换持有者
    claim(2, 5_000, { status: 'claimed', owner: 'core-b', attempts: 1, leaseExpiresAt: T0 + 95_000 }),
    // 核对后放回队列，再以新尝试认领
    claim(3, 6_000, { status: 'ready', attempts: 1 }),
    claim(4, 7_000, { status: 'claimed', owner: 'core-b', attempts: 2, leaseExpiresAt: T0 + 97_000 }),
    claim(5, 9_000, { status: 'completed', owner: 'core-b', attempts: 2 }),
  ];
  assert.deepEqual(checkClaims(events), []);
});

test('认领：租约未过期就被新尝试抢走是双重认领；租约过期后的接管要人核对；尝试次数倒退是错误', () => {
  const stolen = checkClaims([
    claim(1, 0, { status: 'claimed', owner: 'core-a', attempts: 1, leaseExpiresAt: T0 + 90_000 }),
    claim(2, 10_000, { status: 'claimed', owner: 'core-b', attempts: 2, leaseExpiresAt: T0 + 100_000 }),
  ]);
  assert.equal(stolen.length, 1);
  assert.equal(stolen[0].level, 'error');
  assert.match(stolen[0].message, /租约未过期/);

  const takeover = checkClaims([
    claim(1, 0, { status: 'claimed', owner: 'core-a', attempts: 1, leaseExpiresAt: T0 + 90_000 }),
    claim(2, 120_000, { status: 'claimed', owner: 'core-b', attempts: 2, leaseExpiresAt: T0 + 210_000 }),
  ]);
  assert.deepEqual(takeover.map(f => f.level), ['warn']);

  // 事件乱序传入也按序号回放
  const backwards = checkClaims([
    claim(2, 1_000, { status: 'claimed', owner: 'core-a', attempts: 1 }),
    claim(1, 0, { status: 'claimed', owner: 'core-a', attempts: 3 }),
  ]);
  assert.deepEqual(backwards.map(f => f.level), ['error']);
  assert.match(backwards[0].message, /倒退/);
});

test('外部操作：同一工作项多个 PR、多次合并、多个发布运行是错误；未确认的操作要人核对', () => {
  const findings = checkOperations([
    { key: 'w1:deliver:1:pull_request', workItemId: 'w1', kind: 'pull_request', status: 'done', result: { number: 3 } },
    { key: 'w1:deliver:2:pull_request', workItemId: 'w1', kind: 'pull_request', status: 'done', result: { number: 3 } },
    { key: 'w2:deliver:1:pull_request', workItemId: 'w2', kind: 'pull_request', status: 'done', result: { number: 4 } },
    { key: 'w2:deliver:2:pull_request', workItemId: 'w2', kind: 'pull_request', status: 'done', result: { number: 5 } },
    { key: 'w2:merge:1:merge', workItemId: 'w2', kind: 'merge', status: 'done', result: { mergedSha: 'aaa' } },
    { key: 'w2:merge:2:merge', workItemId: 'w2', kind: 'merge', status: 'done', result: { mergedSha: 'bbb' } },
    { key: 'w2:release:v1', workItemId: 'w2', kind: 'release', status: 'done', result: { runId: 11 } },
    { key: 'w2:release:v2', workItemId: 'w2', kind: 'release', status: 'pending', result: { runId: 12 } },
  ]);
  assert.deepEqual(findings.map(f => [f.level, f.message.split('：')[0]]), [
    ['error', '工作项 w2 开了多个 PR'],
    ['error', '工作项 w2 合并成功 2 次'],
    ['error', '工作项 w2 对应多个发布运行'],
    ['warn', '外部操作 w2:release:v2（release）仍未确认结果'],
  ]);
  // 中断后被取代的合并记录（没有合并提交）不算再合并一次（#43）
  assert.deepEqual(checkOperations([
    { key: 'w1:merge:1:merge', workItemId: 'w1', kind: 'merge', status: 'done', result: { headSha: 'h', supersededBy: 'w1:merge:2:merge' } },
    { key: 'w1:merge:2:merge', workItemId: 'w1', kind: 'merge', status: 'done', result: { mergedSha: 'aaa' } },
  ]), []);
  // 同一个 PR 被多次尝试更新、同一次发布被反复核验都不算重复
  assert.deepEqual(checkOperations([
    { key: 'w1:release:v1', workItemId: 'w1', kind: 'release', status: 'done', result: { runId: 11 } },
    { key: 'w1:merge:1:merge', workItemId: 'w1', kind: 'merge', status: 'done', result: { mergedSha: 'aaa' } },
  ]), []);
});

test('通知：重试后才成功的提示人工核对是否重复，发送失败的提示原因', () => {
  const findings = checkNotifications([
    { key: 'a', status: 'sent', attempts: 1 },
    { key: 'b', status: 'sent', attempts: 3 },
    { key: 'c', status: 'failed', attempts: 5, lastError: '网络中断' },
    { key: 'd', status: 'pending', attempts: 0 },
  ]);
  assert.deepEqual(findings.map(f => f.level), ['warn', 'warn']);
  assert.match(findings[0].message, /通知 b 重试 2 次后才成功/);
  assert.match(findings[1].message, /网络中断/);
});

test('coordinator invariants: no new attempt before exit is confirmed, loads carry the new control version, remote stops wait for receipts, publishes are not duplicated', async () => {
  const { checkInstructions, checkRemoteStops, checkCoordinationActions } = await import('../scripts/acceptance/invariants.ts');
  const claim = (seq, createdAt, attempts, controlVersion, stage = 's', workItemId = 'w') => ({ seq, createdAt, stage: { id: stage, workItemId, status: 'claimed', attempts, controlVersion } });
  const instruction = { id: 'i', targetWorkItemId: 'w', status: 'loaded', controlVersion: 2, createdAt: '2026-01-01T00:00:10Z', exitConfirmedAt: '2026-01-01T00:00:20Z', loadedStageId: 's', loadedAttempt: 2 };
  assert.deepEqual(checkInstructions([instruction], [claim(1, '2026-01-01T00:00:00Z', 1, 1), claim(5, '2026-01-01T00:00:30Z', 2, 2)]), []);
  assert.match(checkInstructions([instruction], [claim(1, '2026-01-01T00:00:00Z', 1, 1), claim(3, '2026-01-01T00:00:15Z', 2, 2)])[0].message, /确认旧执行退出前/);
  assert.match(checkInstructions([instruction], [claim(5, '2026-01-01T00:00:30Z', 2, 1)])[0].message, /控制版本 1 低于要求的 2/);
  // 没确认退出的要求：之后任何新尝试都是违规
  assert.equal(checkInstructions([{ ...instruction, exitConfirmedAt: undefined, loadedStageId: undefined }], [claim(9, '2026-01-02T00:00:00Z', 2, 2)]).length, 1);

  const stop = { attemptKey: 's-a1', stageId: 's', attempt: 1, machineId: 'm', requestedAt: '2026-01-01T00:00:10Z', confirmedAt: '2026-01-01T00:00:20Z' };
  assert.deepEqual(checkRemoteStops([stop], [claim(5, '2026-01-01T00:00:30Z', 2, 2)]), []);
  assert.match(checkRemoteStops([stop], [claim(4, '2026-01-01T00:00:15Z', 2, 2)])[0].message, /回执停止前/);
  const pending = checkRemoteStops([{ ...stop, confirmedAt: undefined }], []);
  assert.deepEqual(pending.map(f => f.level), ['warn']);

  assert.deepEqual(checkCoordinationActions([{ messageId: 'm1', kind: 'publish', status: 'done' }], [{ messageId: 'm1', workItemId: 'w1' }]), []);
  assert.match(checkCoordinationActions([], [{ messageId: 'm1', workItemId: 'w1' }, { messageId: 'm1', workItemId: 'w2' }])[0].message, /发布了 2 个工作项/);
  assert.equal(checkCoordinationActions([{ messageId: 'm2', kind: 'relate', status: 'pending' }], [])[0].level, 'warn');
});
