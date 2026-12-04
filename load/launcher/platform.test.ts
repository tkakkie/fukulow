import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostRecord } from '../harness-core/host-record.ts';
import { darwin, linux } from './platform.ts';

test('platform parts: sleep prevention and conditions', () => {
  assert.deepEqual(darwin.inhibit(['node', 'x']), ['caffeinate', '-dimsu', 'node', 'x']);
  assert.deepEqual(linux.inhibit(['node', 'x']), ['node', 'x']);
  assert.ok(linux.violations({ platform: 'linux', logicalCpus: 1, governors: null, ac: null, updateUnits: null, sleepUnits: null, snapHold: null } as unknown as HostRecord).length > 0);
});
