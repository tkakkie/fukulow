import assert from 'node:assert/strict';
import test from 'node:test';
import { formatHostBusy, parseHostBusy } from './host-busy.ts';

test('the HOST-BUSY formatter preserves the marker line and round-trips the jobs and session', () => {
  const at = new Date('2026-11-26T00:00:00.000Z');
  const jobs = ['smoke-870', 'stage1-870', 'stage2-870'];
  const line = formatHostBusy('diagnosis: #870', jobs, at, 'sess-1');
  assert.equal(line, 'diagnosis: #870: smoke-870, stage1-870, stage2-870 2026-11-26T00:00:00.000Z session sess-1\n');
  assert.deepEqual(parseHostBusy(line), { jobs, session: 'sess-1' });
  assert.equal(parseHostBusy(line.replace(' session sess-1', '')), null);
  assert.equal(parseHostBusy(line + 'extra line\n'), null);
});
