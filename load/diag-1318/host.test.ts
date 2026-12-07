import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { checkIdle, diskHeadroom, localDocker } from './host.ts';

test('host refuses other containers, workers and high or unreadable idle load', () => {
  assert.doesNotThrow(() => checkIdle(['db'], true, 1.5, '2 node load/diag-1318/run.ts', 'db', 2));
  assert.throws(() => checkIdle(['db'], true, 1.5, '3 playwright', 'db', 2), /workers/);
  assert.throws(() => checkIdle(['db'], true, 1.5, '', 'db\nother', 2), /containers/);
  assert.throws(() => checkIdle(['db'], true, 3, '', 'db', 2), /load average/);
  assert.throws(() => checkIdle(['db'], true, NaN, '', 'db', 2), /load average/);
});

test('Stage W requires a local Docker endpoint and readable disk headroom', () => {
  assert.doesNotThrow(() => localDocker({}, () => 'unix:///var/run/docker.sock'));
  assert.throws(() => localDocker({DOCKER_HOST: 'ssh://example.invalid'}), /local Docker/);
  assert.ok(diskHeadroom(tmpdir(), 0) > 0);
  assert.throws(() => diskHeadroom(tmpdir(), Number.MAX_SAFE_INTEGER), /disk preflight/);
});
