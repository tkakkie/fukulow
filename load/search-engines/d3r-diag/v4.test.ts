import assert from 'node:assert/strict';
import test from 'node:test';
import { cells } from './plan.ts';
import { verifyRun } from './run-validity.ts';
import { v4Availability, v4Statement, type V4Status } from './v4.ts';

test('a V4 statement failure excludes V4 after cleanup and skips its remaining cells', async () => {
  const events: V4Status[] = [];
  const v4 = v4Availability(event => events.push(event));
  const calls: string[] = [];
  assert.equal(await v4.attempt('W1/2/T1-224-V4/P', () => v4Statement(async sql => {
    calls.push(sql);
    return calls.length === 1 ? '42P19' : '';
  }, 'EXECUTE diag_page();', true)), undefined);
  assert.deepEqual(calls.slice(1), ['ROLLBACK;', 'DEALLOCATE diag_page;']);
  assert.deepEqual(events, [{status: 'NOT RUN', at: 'W1/2/T1-224-V4/P', sqlstate: '42P19',
    reason: 'V4 SQL failed (SQLSTATE 42P19)'}]);
  assert.equal(await v4.attempt('later V4', async () => assert.fail('V4 ran after exclusion')), undefined);

  const v4Cell = cells().find(cell => cell.variant === 'V4')!;
  const v1Cell = {...v4Cell, variant: 'V1' as const};
  const schedule = [[{kind: 'cell' as const, cell: v4Cell}, {kind: 'cell' as const, cell: v1Cell}]];
  verifyRun({records: [], isolated: {}, check(name, ok, details) {
    if (name.startsWith('No missing')) {
      assert.equal(ok, false);
      assert.deepEqual(details, {planned: ['W1/1/T1-1-V1/P'], observed: []});
    }
  }}, schedule, [], 3, 'W1', v4.eligible);
});

test('infrastructure failures during V4 propagate and leave the variant eligible', async () => {
  const v4 = v4Availability(() => assert.fail('Shared failure marked V4 NOT RUN'));
  for (const state of ['08006', '42P01', '42501', '53100', '57P01', ':SQLSTATE']) {
    await assert.rejects(v4.attempt('V4', () => v4Statement(async () => state, 'PREPARE diag_page AS SELECT 1;')),
      /Unexpected V4 statement SQLSTATE/);
  }
  const lost = new Error('Connection lost');
  await assert.rejects(v4.attempt('V4', () => v4Statement(async () => { throw lost; }, 'EXECUTE diag_page();')), lost);
  await assert.rejects(v4.attempt('V4', () => v4Statement(async sql => {
    if (sql === 'ROLLBACK;') throw lost;
    return '42P19';
  }, 'EXECUTE diag_page();', true)), lost);
  assert.equal(v4.eligible, true);
});
