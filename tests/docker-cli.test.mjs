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
  return { docker: new DockerCli(bin, { retryDelayMs: 10 }), calls: () => readFileSync(log, 'utf8').trim().split('\n') };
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

/** 只回答 info 与 run 的假 docker：info 输出给定的安全选项，run 按 runFails 失败并输出 runc 的 AppArmor 报错 */
function fakeDockerInfo(t, { securityOptions, infoFails = false, runFails = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls.log');
  const bin = join(dir, 'docker');
  writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
if (args[0] === 'info') { if (${infoFails}) process.exit(1); console.log(${JSON.stringify(JSON.stringify(securityOptions))}); process.exit(0); }
if (args[0] === 'run') {
  if (${runFails}) { console.error('docker: Error response from daemon: unable to apply apparmor profile: apparmor failed to apply profile: write fsmount:fscontext:proc/thread-self/attr/apparmor/exec: no such file or directory'); process.exit(125); }
  console.log('cid'); process.exit(0);
}
process.exit(2);
`);
  chmodSync(bin, 0o755);
  return { docker: new DockerCli(bin, { retryDelayMs: 10 }), calls: () => readFileSync(log, 'utf8').trim().split('\n') };
}

test('appArmorEnabled: follows docker info security options and caches the answer', async t => {
  const linux = fakeDockerInfo(t, { securityOptions: ['name=apparmor', 'name=seccomp,profile=builtin', 'name=cgroupns'] });
  assert.equal(await linux.docker.appArmorEnabled(), true);
  assert.equal(await linux.docker.appArmorEnabled(), true);
  assert.equal(linux.calls().filter(call => call.startsWith('info')).length, 1);
  const desktop = fakeDockerInfo(t, { securityOptions: ['name=seccomp,profile=builtin', 'name=cgroupns'] });
  assert.equal(await desktop.docker.appArmorEnabled(), false);
});

test('appArmorEnabled: a failed docker info is not cached', async t => {
  const broken = fakeDockerInfo(t, { securityOptions: [], infoFails: true });
  assert.equal(await broken.docker.appArmorEnabled(), false);
  assert.equal(await broken.docker.appArmorEnabled(), false);
  assert.equal(broken.calls().filter(call => call.startsWith('info')).length, 2);
});

test('runDetached: a missing AppArmor profile names the profile and where to install it', async t => {
  const { docker } = fakeDockerInfo(t, { securityOptions: ['name=apparmor'], runFails: true });
  const spec = { name: 'c', image: 'i', labels: {}, mounts: [], workdir: '/w', env: {}, command: ['true'] };
  await assert.rejects(docker.runDetached({ ...spec, securityOpts: ['seccomp=/x.json', 'apparmor=agent-os-codex'] }),
    /启动容器失败（宿主机还没载入 AppArmor 规则 agent-os-codex，安装方法见 docs\/deployment\.md「Linux 上的 Codex」）：docker: Error/);
  // 没指定 AppArmor 规则时不加提示
  await assert.rejects(docker.runDetached(spec), error => /^启动容器失败：docker: Error/.test(error.message));
});
