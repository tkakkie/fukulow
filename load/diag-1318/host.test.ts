import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOutput } from './disk.ts';
import { checkIdle, localDocker } from './host.ts';

test('host refuses other containers, workers and high or unreadable idle load', () => {
  assert.doesNotThrow(() => checkIdle(['db'], true, 1.5, '2 node load/diag-1318/run.ts', 'db', 2));
  assert.throws(() => checkIdle(['db'], true, 1.5, '3 playwright', 'db', 2), /workers/);
  assert.throws(() => checkIdle(['db'], true, 1.5, '', 'db\nother', 2), /containers/);
  assert.throws(() => checkIdle(['db'], true, 3, '', 'db', 2), /load average/);
  assert.throws(() => checkIdle(['db'], true, NaN, '', 'db', 2), /load average/);
});

test('Stage W requires a local Docker endpoint and readable disk headroom', t => {
  assert.doesNotThrow(() => localDocker({}, () => 'unix:///var/run/docker.sock'));
  assert.throws(() => localDocker({DOCKER_HOST: 'ssh://example.invalid'}), /local Docker/);
  const dir = mkdtempSync(join(tmpdir(), 'stage-w-host-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  assert.throws(() => createOutput(join(dir, 'out'), dir, {docker: Number.MAX_SAFE_INTEGER, output: 0}), /disk preflight/);
  assert.doesNotThrow(() => createOutput(join(dir, 'out'), dir, {docker: 0, output: 0}));
});
