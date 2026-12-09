import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.ts';
import { refillScript } from './refill-warmup.ts';

test('both arms prepare and warm the fixed refill workload before opening the timed bracket', () => {
  const { readers, discardedWarmupsPerReaderPerBlock } = config.replay;
  for (const arm of ['A', 'B']) {
    const prepare = ['PREPARE refill AS ' + arm, 'PREPARE recipients AS ' + arm];
    const queries = ['EXECUTE refill', 'EXECUTE recipients'];
    const lines = refillScript(prepare, queries).trimEnd().split('\n');
    const boundary = lines.findIndex(line => line.startsWith('\\shell'));
    assert.deepEqual(lines.slice(0, boundary), ['\\if :replay_iteration = 0', ...prepare,
      ...Array.from({ length: readers * discardedWarmupsPerReaderPerBlock }, () => queries).flat()]);
    assert.deepEqual(lines.slice(boundary + 1), ['\\else', ...queries, '\\endif', '\\set replay_iteration :replay_iteration + 1']);
  }
});
