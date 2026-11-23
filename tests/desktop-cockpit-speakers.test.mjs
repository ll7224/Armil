import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

test('round conclusions identify the actual Claude, Codex or agy speaker', async t => {
  const dom = new JSDOM('<div id="app"></div>');
  const originals = new Map(['window', 'document'].map(key => [key, globalThis[key]]));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  t.after(() => { dom.window.close(); for (const [key, value] of originals) globalThis[key] = value; });
  const { sessionRoundsHtml } = await import('../desktop/src/ui/cockpit.ts');
  const rounds = [{ number: 1, state: 'review', inputs: [], steps: [], conclusion: '核对完成。', durationMs: 1 }];
  const root = document.querySelector('#app');
  for (const speaker of ['Claude', 'Codex', 'agy', '<img src=x onerror=alert(1)>']) {
    root.innerHTML = sessionRoundsHtml(rounds, new Set(), new Set(), speaker);
    assert.equal(root.querySelector('.session-answer > .session-speaker').textContent, speaker);
    assert.equal(root.querySelector('img'), null);
  }
  root.innerHTML = sessionRoundsHtml(rounds);
  assert.equal(root.querySelector('.session-answer > .session-speaker').textContent, 'Claude', 'existing callers retain their default');
});
