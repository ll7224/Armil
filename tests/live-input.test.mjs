import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';

function writeAck(dir, seq) {
  writeFileSync(join(dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));
}

test('the inbox numbers inputs, reports what the relay acknowledged, and refuses after it is closed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  assert.equal(inbox.send(claudeUserLine('任务'), { actor: 'core', text: '（任务提示词）' }), 1);
  assert.equal(inbox.send(claudeUserLine('顺便补个测试'), { actor: 'admin', text: '顺便补个测试' }), 2);
  assert.deepEqual(JSON.parse(JSON.parse(readFileSync(join(dir, 'inbox', '2.json'), 'utf8')).line).message.content[0], { type: 'text', text: '顺便补个测试' });
  assert.deepEqual(inbox.inputs().map(i => [i.seq, i.text, i.delivered]), [[2, '顺便补个测试', false]], 'the task prompt itself is not listed');
  writeAck(dir, 2);
  assert.equal(inbox.inputs()[0].delivered, true);
  assert.equal(new AttemptInbox(dir).send(claudeUserLine('再一条')), 3);
  inbox.close();
  assert.throws(() => inbox.send(claudeUserLine('太晚了')), /结束输入/);
});
