import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerCli } from '../src/task-center/docker.ts';

/**
 * 假 docker 可执行文件：version 总是成功；image inspect 与 image ls 的结果由参数决定，并把每次调用记进日志。
 * @param inspectOk 按标签 inspect 是否成功
 * @param listed image ls 是否能列出镜像
 */
function fakeDocker(t, { inspectOk, listed }) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls.log');
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
if (args[0] === 'version') { console.log('29.0.0'); process.exit(0); }
if (args[0] === 'image' && args[1] === 'inspect') {
  if (${inspectOk}) { console.log('sha256:abc'); process.exit(0); }
  console.error('Error response from daemon: {"message":"No such image: ' + args[2] + '"}'); process.exit(1);
}
if (args[0] === 'image' && args[1] === 'ls') { if (${listed}) console.log('675eaa9baeff'); process.exit(0); }
process.exit(2);
`);
  chmodSync(bin, 0o755);
  return { docker: new DockerCli(bin), calls: () => readFileSync(log, 'utf8').trim().split('\n') };
}

test('image check: inspect by tag succeeds → available without falling back', async t => {
  const { docker, calls } = fakeDocker(t, { inspectOk: true, listed: true });
  assert.equal(await docker.unavailableReason('agent-os-worker:latest'), undefined);
  assert.ok(!calls().some(call => call.startsWith('image ls')));
});

test('image check: inspect by tag keeps failing but image ls lists it → available (Docker Desktop tag lookup glitch)', async t => {
  const { docker, calls } = fakeDocker(t, { inspectOk: false, listed: true });
  assert.equal(await docker.unavailableReason('agent-os-worker:latest'), undefined);
  assert.deepEqual(calls().slice(1), ['image inspect agent-os-worker:latest --format {{.Id}}', 'image ls --quiet agent-os-worker:latest']);
});

test('image check: neither inspect nor image ls finds it → unavailable after retries, with the docker error', async t => {
  const { docker, calls } = fakeDocker(t, { inspectOk: false, listed: false });
  const reason = await docker.unavailableReason('agent-os-worker:latest');
  assert.match(reason, /Worker 镜像 agent-os-worker:latest 不存在，请先运行 pnpm center:worker-image/);
  assert.match(reason, /No such image: agent-os-worker:latest/);
  assert.equal(calls().filter(call => call.startsWith('image inspect')).length, 5, 'retries 5 times before giving up');
  assert.equal(calls().filter(call => call.startsWith('image ls')).length, 5);
});
