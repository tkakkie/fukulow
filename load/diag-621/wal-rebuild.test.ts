import assert from 'node:assert/strict';
import test from 'node:test';
import { rebuildCheckpointFailure } from './wal/wal-rebuild.ts';

test('rebuild rejects a checkpoint that starts before counters advance', () => {
  const counters = { timed: 0, requested: 1, done: 1 };
  const start = 'LOG:  rebuild-marker start', end = 'LOG:  rebuild-marker end';
  const prep = 'LOG:  checkpoint complete: explicit checkpoint';
  const checkpoint = 'LOG:  checkpoint starting: wal';
  const logs = (...lines: string[]) => lines.join('\n');
  assert.equal(rebuildCheckpointFailure(counters, counters, logs(prep, start, end, checkpoint), 'rebuild-marker'), undefined);
  assert.match(rebuildCheckpointFailure(counters, counters, logs(prep, start, checkpoint, end), 'rebuild-marker') ?? '',
    /INVALID checkpoint activity/);
  assert.match(rebuildCheckpointFailure(counters, { ...counters, timed: 1 }, logs(start, end), 'rebuild-marker') ?? '',
    /INVALID checkpoint activity/);
  assert.match(rebuildCheckpointFailure(counters, counters, logs(start, checkpoint), 'rebuild-marker') ?? '',
    /INVALID missing.*boundaries/);
});
