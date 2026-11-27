import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('single-agent rounds omit redundant speaker labels while handoff/multi-agent rounds identify each speaker safely', async t => {
  const dom = new JSDOM('<div id="app"></div>');
  const originals = new Map(['window', 'document'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  t.after(() => { dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const { sessionRoundsHtml } = await import('../desktop/src/ui/cockpit.ts');
  const singleRounds = [{ number: 1, state: 'review', inputs: [], steps: [], conclusion: '核对完成。', durationMs: 1 }];
  const root = document.querySelector('#app');
  root.innerHTML = sessionRoundsHtml(singleRounds, new Set(), new Set(), 'Claude');
  assert.equal(root.querySelector('.session-answer > .session-speaker'), null, 'single-agent sessions omit redundant speaker headings');

  const at = '2026-11-27T00:00:00Z';
  for (const speaker of ['Claude', 'Codex', 'agy', '<img src=x onerror=alert(1)>']) {
    const handoffRounds = [
      { number: 1, state: 'review', inputs: [], steps: [], conclusion: '第一轮。', durationMs: 1, agent: { id: 'a1', engine: 'claude-code' } },
      { number: 2, state: 'review', inputs: [], steps: [], conclusion: '接手完成。', durationMs: 1, agent: { id: 'a2', engine: 'codex' }, handoff: { fromAgentId: 'a1', toAgentId: 'a2', fromAttempt: 1, at } },
    ];
    root.innerHTML = sessionRoundsHtml(handoffRounds, new Set(), new Set(), 'Claude', undefined, [], id => id === 'a2' ? speaker : 'Claude');
    assert.deepEqual([...root.querySelectorAll('.session-answer > .session-speaker')].map(n => n.textContent), ['Claude', speaker]);
    assert.equal(root.querySelector('img'), null);
  }
});
