import test from 'node:test';
import assert from 'node:assert/strict';
import { CockpitApp } from '../desktop/src/ui/cockpit.ts';
import { createWorkbenchState } from '../desktop/src/workbench.ts';

test('a refresh requested after publish or handoff waits for a fresh snapshot instead of selecting a missing session', async () => {
  const reads = [];
  const snapshot = items => ({ available: true, items });
  const app = Object.assign(Object.create(CockpitApp.prototype), {
    lifetime: new AbortController(), reading: false, refreshAgain: false, refreshWaiters: [],
    workbench: createWorkbenchState(),
    collabDefaults: { captureGeneration: () => 0, applySnapshot() {}, pruneSessions() {} },
    followupExpanded: new Map(), dismissedCollabBars: new Map(), recentConfirmedCollab: new Map(),
    syncSessionStream() {}, refreshCoreHealth() {},
    loadedOlderRounds: new Map(), summaryRounds: new Map(),
    collabStageVersion: new Map(), collabLatestSeq: new Map(), collabPatchInFlight: new Set(), collabNeedsReconcile: new Set(),
    expandedGoalContRounds: new Map(), goalExpanded: new Map(), goalEditing: new Map(), goalBudgetDrafts: new Map(), goalNotices: new Map(),
    sessionDraftRev: new Map(), goalConfirmAgyClear: new Set(), goalBusy: new Set(), sessionGoalArmed: new Set(),
    runningRoundStartMs: new Map(), dismissedMissedReviewRounds: new Set(), pendingConfigLocks: new Map(), pendingCollabLocks: new Map(), optimisticInputs: new Map(),
    client: { cockpit() { return new Promise(resolve => reads.push(resolve)); } },
    notifyWaiting() {}, render() {}, openPendingTerminal() {},
  });
  const oldRead = app.refresh();
  let newReadCompleted = false;
  const afterCreate = app.refresh().then(() => { newReadCompleted = true; });
  reads[0](snapshot([]));
  await oldRead;
  assert.equal(reads.length, 2, 'the queued refresh starts after the old snapshot');
  assert.equal(newReadCompleted, false, 'the create flow must not proceed with the old snapshot');
  reads[1](snapshot([{ workItem: { id: 'new-session' }, stage: { attempts: 1 }, session: { rounds: [] } }]));
  await afterCreate;
  assert.equal(app.loadError, '');
  assert.equal(app.data.items[0].workItem.id, 'new-session');
  assert.equal(newReadCompleted, true);
  assert.equal(app.reading, false);
});
