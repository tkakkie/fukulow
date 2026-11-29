import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cells, marginUs } from './cells.ts';
import { fixture } from './fixture.ts';
import { cutoff, judge, overall, type Boundary, type Values } from './judge.ts';
import { writeLive } from './workload.ts';

const [r1, r2, n0] = cells;
const values = (rows = 0, oldestUs = 0): Values => ({ organizations: { busy: { rows, oldestUs } }, total: { rows, oldestUs } });
function trace(times = [30, 92, 155, 217], rows = [0, 0, 0, 0]): Boundary[] {
  return times.map((seconds, index) => {
    const atUs = seconds * 1_000_000;
    const aligned = values(rows[index]);
    return { atUs, warnings: [], sample: { aligned, raw: index < 2 ? aligned : values(index * 50, index * 1000),
      elapsedMs: 20, cutoffUs: cutoff(atUs, index >= 2 ? times[index - 1] * 1_000_000 : undefined) } };
  });
}

test('the first event is only a boundary and raw growth never decides the aligned comparison', () => {
  const observations = trace();
  assert.equal(observations[1].sample?.cutoffUs, observations[1].atUs);
  assert.equal(judge(r2, observations, [], true).verdict, 'PASS');
  assert.equal(judge(r2, observations.slice(0, 3), [], true).verdict, 'INVALID');
});

test('a slow purge fails as the surviving aligned cohort grows', () => {
  const result = judge(r2, trace(undefined, [500, 1000, 2000, 3000]), [], true);
  assert.equal(result.verdict, 'FAIL');
  assert.ok(result.failures.some(reason => reason.includes('total backlog')));
});

test('age growth in one Organization fails even when rows and total oldest age hold', () => {
  const observations = trace();
  const baseline = { organizations: { a: { rows: 1, oldestUs: 10 }, b: { rows: 1, oldestUs: 2 } }, total: { rows: 2, oldestUs: 10 } };
  const later = { ...baseline, organizations: { ...baseline.organizations, b: { rows: 1, oldestUs: 3 } } };
  observations[1].sample!.aligned = baseline;
  observations[2].sample!.aligned = later;
  observations[3].sample!.aligned = later;
  const result = judge(r2, observations, [], true);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.failures, ['Sweep 2: b backlog grew']);
});

test('a warning gap after the consecutive run neither advances the cutoff nor hides growth', () => {
  const observations = trace([30, 92, 155, 217, 280, 342], [0, 1, 1, 1, 99, 2]);
  observations[4].warnings = ['operation_receipts_expiry'];
  observations[5].sample!.cutoffUs = observations[3].atUs - marginUs;
  const result = judge(r2, observations, [], true);
  assert.equal(result.incomplete, 1);
  assert.equal(result.verdict, 'FAIL');
  assert.ok(result.failures.some(reason => reason.startsWith('Sweep 5')));
  observations[5].sample!.cutoffUs = observations[4].atUs;
  assert.equal(judge(r2, observations, [], true).verdict, 'INVALID');
});

test('a warning gap before the third complete sweep invalidates the cell', () => {
  const observations = trace([30, 92, 155, 217, 280, 342], [0, 0, 0, 0, 0, 0]);
  observations[2].warnings = ['operation_receipts_discovery'];
  observations[3].sample!.cutoffUs = observations[1].atUs - marginUs;
  assert.equal(judge(r2, observations, [], true).verdict, 'INVALID');
});

test('two incomplete sweeps are invalid even after three consecutive complete sweeps', () => {
  const observations = trace([30, 92, 155, 217, 280, 342], [0, 0, 0, 0, 0, 0]);
  for (const index of [4, 5]) observations[index].warnings = ['operation_receipts_discovery'];
  assert.equal(judge(r2, observations, [], true).verdict, 'INVALID');
});

test('an early sweep is invalid and the exact tolerance is accepted', () => {
  assert.equal(judge(r2, trace([30, 90.999999, 153, 215]), [], true).verdict, 'INVALID');
  assert.equal(judge(r2, trace([30, 91, 153, 215]), [], true).verdict, 'PASS');
  assert.equal(judge(n0, trace([0, 1, 2, 3]), [], true).verdict, 'PASS');
});

test('a late sweep without a warning is counted and its growth still fails', () => {
  const result = judge(r2, trace([30, 92, 156.5, 218.5], [0, 0, 1, 0]), [], true);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.lateSweeps, 1);
  assert.equal(result.lateExtraSeconds, 1.5);
  assert.equal(judge(r2, trace([30, 92, 156, 219]), [], true).lateSweeps, 0);
});

test('missing samples and a seed mismatch invalidate the cell', () => {
  assert.equal(judge(r2, trace(), [], false).verdict, 'INVALID');
  const observations = trace();
  observations[0].sample = null;
  assert.ok(judge(r2, observations, [], true).invalid.includes('Missing sweep sample'));
  const slow = trace();
  slow[2].sample!.elapsedMs = 100;
  const result = judge(r2, slow, [], true);
  assert.equal(result.verdict, 'INVALID');
  assert.equal(result.incomplete, 2);
});

test('one live batch more than 1 s late invalidates an otherwise passing cell', async t => {
  const cell = { ...r2, seconds: 0.2 };
  let elapsedMs = 0;
  t.mock.method(performance, 'now', () => elapsedMs);
  const clock = { startMs: 0, startUs: Date.UTC(2026, 0, 10) * 1000, endUs: 0 };
  const f = fixture(cell, clock.startUs);
  const sql = { query: async () => { elapsedMs += 1000; return '200'; } };
  const signal = new AbortController().signal;
  const onLimit = await writeLive(cell, f, sql, clock, signal);
  assert.equal(onLimit.lateBatches, 0);
  assert.equal(judge(cell, trace(), [], true, { live: onLimit }).verdict, 'PASS');
  elapsedMs = 1;
  const late = await writeLive(cell, f, sql, clock, signal);
  assert.equal(late.lateBatches, 1);
  assert.equal(late.committedRows, late.scheduledRows);
  const result = judge(cell, trace(), [], true, { live: late });
  assert.equal(result.verdict, 'INVALID');
  assert.deepEqual(result.invalid, ['Live batches more than 1000 ms late: 1']);
});

test('committing fewer live rows than scheduled invalidates an otherwise passing cell', async () => {
  const cell = { ...r2, seconds: 0.2 };
  const clock = { startMs: performance.now(), startUs: Date.UTC(2026, 0, 10) * 1000, endUs: 0 };
  const f = fixture(cell, clock.startUs);
  const live = await writeLive(cell, f, { query: async () => '199' }, clock, new AbortController().signal);
  assert.equal(live.scheduledRows, 200);
  assert.equal(live.committedRows, 199);
  const result = judge(cell, trace(), [], true, { live });
  assert.equal(result.verdict, 'INVALID');
  assert.deepEqual(result.invalid, ['Live row shortfall: 199 committed of 200 scheduled']);
});

test('R1-D uses 272 elapsed seconds, with reach diagnostic only and missing polls invalid', () => {
  const polls = Array.from({ length: r1.seconds - 1 }, (_, i) => ({
    second: i + 1, elapsedMs: (i + 1) * 1000, rows: i < 263 ? r1.initialRows : i < 271 ? 10 : 0,
  }));
  const pass = judge(r1, trace(), polls, true);
  assert.equal(pass.verdict, 'PASS');
  assert.equal(pass.initialBacklog?.reachedWithinDiagnostic, false);
  polls[271].elapsedMs += 1;
  assert.equal(judge(r1, trace(), polls, true).verdict, 'FAIL');
  assert.equal(judge(r1, trace(), polls.slice(1), true).verdict, 'INVALID');
});

test('N0 must fail and invalid cells take priority', () => {
  assert.equal(overall('PASS', 'PASS', 'FAIL'), 'PASS');
  assert.equal(overall('PASS', 'PASS', 'PASS'), 'INVALID');
  assert.equal(overall('FAIL', 'PASS', 'FAIL'), 'FAIL');
  assert.equal(overall('PASS', 'INVALID', 'FAIL'), 'INVALID');
});
