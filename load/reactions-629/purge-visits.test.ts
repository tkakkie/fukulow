import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.ts';
import { readPurgeVisit, trackPurgeVisits } from './purge-visits.ts';
import { judgeReclaim, type Sweep } from './reclaim.ts';

const organizations = Object.fromEntries(config.reclaim.organizations.map(({ id }, i) =>
  [id, '00000000-0000-0000-0000-' + (i + 1).toString().padStart(12, '0')]));
const empty = { rows: 0, oldestExpiredAgeMs: 0 };
const sample = { organizations: Object.fromEntries(Object.keys(organizations).map(id => [id, empty])), total: empty };
let sequence = 0;
const visit = (sweep: number, id: string, phase = 'discovery', outcome = 'success') => readPurgeVisit(JSON.stringify({
  level: 'TRACE', timestamp: '2026-12-06T00:00:00.123456Z', target: 'fukulow_receipt_purge_measurement',
  fields: { event: 'receipt_purge_visit', organization: organizations[id], sweep, sequence: ++sequence, phase, outcome },
}))!;

test('requires successful outcomes for all active and idle Organizations before sampling', () => {
  const tracker = trackPurgeVisits(organizations);
  const samples = new Map<number, Sweep['sample']>();
  for (const sweep of [1, 2, 3]) {
    for (const id of Object.keys(organizations)) {
      assert.equal(tracker.accept(visit(sweep, id, 'discovery', id === 'active-1' ? 'pending' : 'success')), null);
    }
    assert.deepEqual(tracker.accept(visit(sweep, 'active-1', 'reclaim')), { sweep, atUs: 1796515200123456 });
    samples.set(sweep, sample);
  }
  const evidence = tracker.evidence(samples);
  assert.equal(evidence.visits.length, 63);
  assert.equal(judgeReclaim(evidence.sweeps).status, 'PASS');
  tracker.accept(visit(3, 'active-1', 'reclaim', 'timed-out'));
  assert.equal(judgeReclaim(tracker.evidence(samples).sweeps).status, 'INVALID');
});

test('ignores wrap markers and retains missing, failed and timed-out visits as incomplete sweeps', () => {
  const tracker = trackPurgeVisits(organizations);
  assert.equal(readPurgeVisit(JSON.stringify({
    target: 'fukulow_receipt_purge_measurement', fields: { event: 'receipt_discovery_sweep' },
  })), null);
  for (const id of Object.keys(organizations).filter(id => id !== 'idle-16')) assert.equal(tracker.accept(visit(1, id)), null);
  for (const id of Object.keys(organizations)) {
    const outcome = id === 'idle-16' ? 'timed-out' : id === 'active-1' ? 'failed' : 'success';
    assert.equal(tracker.accept(visit(2, id, 'discovery', outcome)), null);
  }
  const evidence = tracker.evidence(new Map());
  assert.equal(evidence.sweeps[0].visits.length, 19);
  assert.deepEqual(evidence.sweeps[1].visits.at(-1), { organization: 'idle-16', outcome: 'timed-out' });
  assert.equal(judgeReclaim(evidence.sweeps).status, 'INVALID');
  assert.throws(() => visit(2, 'active-1', 'reclaim', 'pending'), /Malformed/);
  assert.throws(() => trackPurgeVisits({}), /20 preregistered/);
});

test('rejects a missing visit even if a later batch for that Organization succeeds', () => {
  const tracker = trackPurgeVisits(organizations);
  tracker.accept(visit(1, 'active-1', 'discovery', 'pending'));
  visit(1, 'active-1', 'reclaim', 'timed-out');
  assert.throws(() => tracker.accept(visit(2, 'active-1', 'reclaim')), /Gap or restart/);
});

test('samples an instrumented B sweep after one successful reclaim for each discovery', () => {
  const tracker = trackPurgeVisits(organizations);
  const ids = Object.keys(organizations);
  for (const [index, id] of ids.entries()) {
    assert.equal(tracker.accept(visit(1, id, 'discovery', 'pending')), null);
    assert.deepEqual(tracker.accept(visit(1, id, 'reclaim')),
      index === ids.length - 1 ? { sweep: 1, atUs: 1796515200123456 } : null);
  }
  assert.equal(tracker.evidence(new Map([[1, sample]])).sweeps[0].visits.length, ids.length);
});
