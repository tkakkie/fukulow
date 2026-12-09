import assert from 'node:assert/strict';
import test from 'node:test';
import { walOrder } from './wal/wal-options.ts';
import { walReporter } from './wal/wal-summary.ts';

test('WAL summary verifies the pair even when R-without-maintenance runs first', () => {
  const order = walOrder(true);
  const reporter = walReporter(order);
  const sample = ({ body }: typeof order[number], termHex: string[]) => ({
    body, termHex, terms: { total: 2 }, verifiedCommits: 1,
    runWal: { lsnBytesPerVerifiedCommit: 200 }, appPhasesMs: {},
  });
  for (const window of order.slice(0, 3)) reporter.record(window.id, sample(window, [window.body]));
  const controlR = order[3];
  assert.throws(() => reporter.record(controlR.id, sample(controlR, ['different'])), /term sets differ.*control/);
  for (const window of order.slice(3)) reporter.record(window.id, sample(window, [window.body]));
  assert.deepEqual(reporter.summary().order, order.map(window => window.id));
  assert.deepEqual(reporter.summary().rows.map(row => row.id), reporter.summary().order);
});
