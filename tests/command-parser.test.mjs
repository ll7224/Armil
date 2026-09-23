import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, parseCliRequest, stripLeadingMentions } from '../src/core/command-parser.ts';

test('stripLeadingMentions handles various mention formats', () => {
  assert.equal(stripLeadingMentions('@Bot /schedules'), '/schedules');
  assert.equal(stripLeadingMentions('@Bot/schedules'), '/schedules');
  assert.equal(stripLeadingMentions('@Bot schedules'), 'schedules');
  assert.equal(stripLeadingMentions('@元始天尊 /schedules'), '/schedules');
  assert.equal(stripLeadingMentions('@元始天尊/schedules'), '/schedules');
  assert.equal(stripLeadingMentions('@元始天尊 @道德天尊 /schedules'), '/schedules');
  assert.equal(stripLeadingMentions('@_user_1 /schedules'), '/schedules');
  assert.equal(stripLeadingMentions('@_user_1@_user_2 /schedules'), '/schedules');
  assert.equal(stripLeadingMentions('/schedules'), '/schedules');
  assert.equal(stripLeadingMentions('schedules'), 'schedules');
});

test('parseCommand handles schedules command with and without mentions or slash', () => {
  assert.deepEqual(parseCommand('/schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('/Schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('SCHEDULES'), { name: 'schedules' });
  assert.deepEqual(parseCommand('@Bot /schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('@Bot/schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('@Bot schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('@道德天尊 /schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('@道德天尊/schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('@道德天尊 schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('@Bot1 @Bot2 /schedules'), { name: 'schedules' });
  assert.deepEqual(parseCommand('  @Bot   /schedules   '), { name: 'schedules' });
});

test('parseCommand handles schedule subcommands', () => {
  assert.deepEqual(parseCommand('/schedule pause task1'), { name: 'schedule', request: 'pause task1' });
  assert.deepEqual(parseCommand('schedule pause task1'), { name: 'schedule', request: 'pause task1' });
  assert.deepEqual(parseCommand('@Bot /schedule resume task1'), { name: 'schedule', request: 'resume task1' });
  assert.deepEqual(parseCommand('@Bot schedule run task1'), { name: 'schedule', request: 'run task1' });
});

test('parseCommand handles standard control commands', () => {
  const commands = ['status', 'team', 'help', 'new', 'resume', 'close'];
  for (const cmd of commands) {
    assert.deepEqual(parseCommand(`/${cmd}`), { name: cmd });
    assert.deepEqual(parseCommand(cmd), { name: cmd });
    assert.deepEqual(parseCommand(`@Bot /${cmd}`), { name: cmd });
    assert.deepEqual(parseCommand(`@Bot/${cmd}`), { name: cmd });
    assert.deepEqual(parseCommand(`@Bot ${cmd}`), { name: cmd });
  }
});

test('parseCommand handles cd and compact commands', () => {
  assert.deepEqual(parseCommand('/cd /workspace'), { name: 'cd', path: '/workspace' });
  assert.deepEqual(parseCommand('cd /workspace'), { name: 'cd', path: '/workspace' });
  assert.deepEqual(parseCommand('@Bot /cd /workspace'), { name: 'cd', path: '/workspace' });
  assert.deepEqual(parseCommand('@Bot cd'), { name: 'cd', path: undefined });

  assert.deepEqual(parseCommand('/compact instructions'), { name: 'compact', instructions: 'instructions' });
  assert.deepEqual(parseCommand('compact instructions'), { name: 'compact', instructions: 'instructions' });
  assert.deepEqual(parseCommand('@Bot /compact'), { name: 'compact', instructions: undefined });
});

test('parseCliRequest handles engine prefixes with mentions', () => {
  assert.deepEqual(parseCliRequest('/claude 帮我分析'), { cliId: 'claude', prompt: '帮我分析' });
  assert.deepEqual(parseCliRequest('claude 帮我分析'), { cliId: 'claude', prompt: '帮我分析' });
  assert.deepEqual(parseCliRequest('@Bot /codex 检查代码'), { cliId: 'codex', prompt: '检查代码' });
  assert.deepEqual(parseCliRequest('@Bot codex 检查代码'), { cliId: 'codex', prompt: '检查代码' });
  assert.deepEqual(parseCliRequest('@Bot/claude 帮我分析'), { cliId: 'claude', prompt: '帮我分析' });
});

test('parseCommand returns undefined for regular chat messages', () => {
  assert.equal(parseCommand('请帮我查看一下当前的 status 怎么样了'), undefined);
  assert.equal(parseCommand('@Bot 请给我一些 help'), undefined);
  assert.equal(parseCommand('我想制定一个 schedule 计划'), undefined);
  assert.equal(parseCommand('我们的 team 今天需要开会'), undefined);
});
