import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { workerImageBuildArgs, workerImageUserMismatch } from '../src/task-center/worker-image.ts';

test('Linux builds remap the worker user to the building user; macOS keeps the image default', () => {
  assert.deepEqual(workerImageBuildArgs({ platform: 'linux', uid: 992, gid: 982 }, 'agent-os-worker:latest', 'docker/worker'),
    ['build', '-t', 'agent-os-worker:latest', '--build-arg', 'WORKER_UID=992', '--build-arg', 'WORKER_GID=982', 'docker/worker']);
  assert.deepEqual(workerImageBuildArgs({ platform: 'darwin', uid: 501, gid: 20 }, 'agent-os-worker:pc06', 'docker/worker', ['--no-cache']),
    ['build', '-t', 'agent-os-worker:pc06', '--no-cache', 'docker/worker']);
  assert.throws(() => workerImageBuildArgs({ platform: 'linux', uid: 0, gid: 0 }, 't', 'docker/worker'), /不要以 root 构建/);
});

test('image user check only reports a mismatch on Linux', () => {
  assert.equal(workerImageUserMismatch({ platform: 'linux', uid: 992, gid: 982 }, 992, 982), undefined);
  assert.match(workerImageUserMismatch({ platform: 'linux', uid: 992, gid: 982 }, 1000, 1000), /node 用户是 1000:1000，当前用户是 992:982/);
  assert.equal(workerImageUserMismatch({ platform: 'darwin', uid: 501, gid: 20 }, 1000, 1000), undefined);
});

test('Dockerfile remaps the node user from WORKER_UID / WORKER_GID before switching to it', () => {
  const dockerfile = readFileSync('docker/worker/Dockerfile', 'utf8');
  const remap = dockerfile.indexOf('usermod -o -u "$WORKER_UID"');
  assert.ok(dockerfile.indexOf('ARG WORKER_UID=1000') >= 0 && remap > 0, 'Dockerfile declares and applies WORKER_UID');
  assert.ok(remap < dockerfile.indexOf('USER node'), 'remap runs as root before USER node');
});
