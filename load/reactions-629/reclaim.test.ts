import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.ts';
import { judgeReclaim, type Sweep } from './reclaim.ts';

const ids = config.reclaim.organizations.map(org => org.id);
function sweep(rows: number, oldestExpiredAgeMs = rows): Sweep & { sample: NonNullable<Sweep['sample']> } {
  const organizations = Object.fromEntries(ids.map((id, index) =>
    [id, index === 0 ? { rows, oldestExpiredAgeMs } : { rows: 0, oldestExpiredAgeMs: 0 }]));
  return {
    visits: ids.map(organization => ({ organization, outcome: 'success' })),
    sample: { organizations, total: { rows, oldestExpiredAgeMs } },
  };
}

test('sweep 1 is the baseline, and unchanged or decreasing backlogs pass', () => {
  assert.equal(judgeReclaim([sweep(5), sweep(5), sweep(0)]).status, 'PASS');
});

test('5, 6, 6 fails against the immediately preceding sweep including baseline', () => {
  assert.deepEqual(judgeReclaim([sweep(5), sweep(6), sweep(6)]), {
    status: 'FAIL', completeSweeps: 3, failures: [{ sweep: 2, organizations: [ids[0]], total: true }],
  });
  assert.equal(judgeReclaim([sweep(5), sweep(3, 6), sweep(2)]).status, 'FAIL');
  assert.equal(judgeReclaim([sweep(5), sweep(3), sweep(4)]).status, 'FAIL');
});

test('one Organization can grow even when the total falls', () => {
  const first = sweep(10, 20);
  const second = sweep(4, 10);
  const redistributed = {
    ...second,
    sample: {
      organizations: { ...second.sample.organizations, [ids[1]]: { rows: 1, oldestExpiredAgeMs: 3 } },
      total: { rows: 5, oldestExpiredAgeMs: 10 },
    },
  };
  assert.deepEqual(judgeReclaim([first, redistributed, sweep(1)]), {
    status: 'FAIL', completeSweeps: 3, failures: [{ sweep: 2, organizations: [ids[1]], total: false }],
  });
});

test('failed or timed-out visits cannot complete a sweep, even if the cursor wrapped', () => {
  const good = sweep(3);
  for (const outcome of ['failed', 'timed-out'] as const) {
    const bad = { visits: [...good.visits, { organization: ids[0], outcome }] };
    assert.equal(judgeReclaim([good, bad, good]).status, 'INVALID');
    assert.equal(judgeReclaim([good, bad, good, good]).status, 'PASS');
  }
  assert.equal(judgeReclaim([good, { visits: good.visits.slice(1) }, good]).status, 'INVALID');
});

test('missing completed sweep sample, nonzero empty age and incorrect total age are invalid', () => {
  const good = sweep(3);
  assert.equal(judgeReclaim([good, good, good, { visits: good.visits }]).status, 'INVALID');
  assert.equal(judgeReclaim([good, good, sweep(0, 1)]).status, 'INVALID');
  const wrongTotalAge = { ...good, sample: { ...good.sample, total: { rows: 3, oldestExpiredAgeMs: 2 } } };
  assert.equal(judgeReclaim([good, good, wrongTotalAge]).status, 'INVALID');
});
