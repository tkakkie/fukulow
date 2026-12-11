import assert from 'node:assert/strict';
import test from 'node:test';
import { positionTables, requireWriterWal } from './c-accounting.ts';
import { verifyAccessRows, verifyPositionScope, verifyRoute } from './c-evidence.ts';
import { cMatrix, historicalPairs } from './c-fixture.ts';
import { compareLocks, reviewLocks, type Lock, type LockSample } from './c-lock-review.ts';

const point = cMatrix(false)[24];
const reject = (reason: string): never => { throw new Error(`FAIL: ${reason}`); };
const activity = (pid: number, application: string, blockers: number[] = []) => ({
  pid, application, blockers, state: 'active', waitEventType: blockers.length ? 'Lock' : null,
  waitEvent: blockers.length ? 'advisory' : null,
});
const lock = (pid: number, mode: string, key: string, granted = true): Lock => ({
  pid, granted, mode, key, locktype: 'advisory', relation: null, page: null, tuple: null, classid: 1,
  objid: key === '#142' ? 142 : 135, objsubid: 1, transactionid: null, virtualxid: null,
});
const sample = (at = 100): LockSample => ({ at,
  activity: [activity(1, 'unread-grant'), activity(2, 'unread-sender', [1])],
  locks: [lock(1, 'ExclusiveLock', '#142'), lock(1, 'ShareLock', '#135/1'), lock(2, 'ExclusiveLock', '#135/1', false)],
});

test('captures matched waiter keys, modes, wait events and blocker PIDs, and withholds missed waits', () => {
  const locks = reviewLocks([sample(), sample(103)], point, 'single', reject);
  assert.deepEqual(locks.missingProof, []);
  assert.deepEqual(locks.blockers, ['unread-grant/advisory/#135/1/ShareLock']);
  assert.deepEqual(Object.values(locks.spans), [3]);
  assert.deepEqual(compareLocks(locks, locks, { upper: 4 }, { lower: 3 }), []);
  const one = sample();
  one.activity[1].blockers = [];
  assert.match(reviewLocks([one], point, 'single', reject).missingProof.join(' '), /blocker PID was not observed/);
  assert.throws(() => reviewLocks([], point, 'single', reject), /missing.*lock evidence/);
  assert.throws(() => reviewLocks([sample(100), sample(99)], point, 'single', reject), /reordered/);
  assert.throws(() => reviewLocks([{ ...sample(), locks: undefined } as unknown as LockSample], point, 'single', reject), /partial/);
});

test('wider or longer blocking evidence is candidate-specific', () => {
  const eager = reviewLocks([sample(), sample(105)], point, 'single', reject);
  const candidate = reviewLocks([sample(), sample(106)], point, 'single', reject);
  candidate.blockers.push('unread-grant/relation/unread_snapshot_totals/AccessExclusiveLock');
  const warning = compareLocks(eager, candidate, { upper: 5 }, { lower: 6 });
  assert.match(warning.join('\n'), /new blocking lock .*AccessExclusiveLock/);
  assert.match(warning.join('\n'), /longer observed blocking span/);
  assert.match(warning.join('\n'), /longer #135 blocking hold bracket/);
  const wrongMode = sample();
  wrongMode.locks[1].mode = 'ExclusiveLock';
  assert.throws(() => reviewLocks([wrongMode], point, 'single', reject), /FAIL: unexpected advisory lock key or mode/);
});

test('ignores idle sessions and refuses active or blocking work outside the fixture probes', () => {
  const outside = activity(3, 'outside');
  const s = sample();
  s.activity.push({ ...outside, state: 'idle' });
  assert.deepEqual(reviewLocks([s], point, 'single', reject).missingProof, []);
  s.activity[2].state = 'active';
  assert.throws(() => reviewLocks([s], point, 'single', reject), /out-of-scope activity/);
  s.activity[2].state = 'idle';
  s.activity[1].blockers = [3];
  assert.throws(() => reviewLocks([s], point, 'single', reject), /out-of-scope activity/);
});

test('route, committed row and scoped-write gates distinguish absent proof from valid violations', () => {
  const route = { pointers: point.members, headers: 1, totals: point.topics, own: historicalPairs(point),
    admitted: point.members, explicit: 0, density: historicalPairs(point) };
  verifyRoute(point, true, route, reject);
  assert.throws(() => verifyRoute(point, true, { ...route, pointers: 0 }, reject), /FAIL: unexpected route/);
  assert.throws(() => verifyRoute(point, true, { ...route, pointers: undefined } as unknown as typeof route, reject), /^Error: missing or partial route/);
  const rows = Object.fromEntries([point.members, 0, 1, point.topics, historicalPairs(point)].map((insert, i) =>
    [positionTables[i], { insert, update: 0, delete: 0 }]));
  verifyAccessRows(point, true, rows, reject);
  rows.unread_snapshots.update = 1;
  assert.throws(() => verifyAccessRows(point, true, rows, reject), /FAIL: unexpected access rows/);
  delete rows.unread_snapshots;
  assert.throws(() => verifyAccessRows(point, true, rows, reject), /missing or invalid committed counts/);
  const scope = (values: boolean[]) => ({ sql: () => JSON.stringify(values) });
  assert.equal(verifyPositionScope(scope(Array(5).fill(false)), 'db', reject).length, 5);
  assert.throws(() => verifyPositionScope(scope([false]), 'db', reject), /missing position scope/);
  assert.throws(() => verifyPositionScope(scope([true, false, false, false, false]), 'db', reject), /FAIL: position writes outside/);
});

test('writer WAL evidence requires bytes, records and FPI even for a zero-FPI sample', () => {
  const wal = { bytes: 100, records: 2, fpi: 0 };
  assert.deepEqual(requireWriterWal(wal, 'fixture'), wal);
  assert.throws(() => requireWriterWal({ ...wal, fpi: NaN }, 'fixture'), /invalid fixture writer WAL/);
  assert.throws(() => requireWriterWal({ ...wal, records: 0 }, 'fixture'), /invalid fixture writer WAL/);
  assert.deepEqual(requireWriterWal({ bytes: 0, records: 0, fpi: 0 }, 'no-op', false), { bytes: 0, records: 0, fpi: 0 });
});
