import assert from 'node:assert/strict';
import test from 'node:test';
import { cMatrix, pointId, type CPoint } from './c-fixture.ts';
import { initializerMarginPoints, initializerMarginProblem, rehearsalBudget, rehearsalReads, runRehearsal,
  type InitializerMargins } from './c-rehearsal.ts';

function capture(planIssue?: string, aaPass = true, structuralFailureAt?: number) {
  const events: string[] = [];
  const plans: [CPoint, number][] = [];
  const timed: [CPoint, number, number][] = [];
  const run = () => runRehearsal({
    stage: phase => events.push(phase),
    async plan(point, index) {
      plans.push([point, index]);
      if (index === structuralFailureAt) throw new Error('read plan exceeded a structural limit');
    },
    planReadiness() { return planIssue; },
    async aa() { return aaPass; },
    async timed(point, index, pairs) { timed.push([point, index, pairs]); },
    aggregate() { events.push('aggregated'); },
    report() { events.push('reported'); },
    withhold(reason) { throw new Error(reason); },
  });
  return { run, events, plans, timed };
}

test('the rehearsal runs the registered plan, A/A, small and full timed work in order', async () => {
  const { run, events, plans, timed } = capture();
  await run();
  assert.deepEqual(events, ['plan-pass', 'plan-readiness', 'aa', 'small-timed', 'full-timed',
    'aggregate', 'aggregated', 'report', 'reported']);
  assert.equal(plans.length, 28);
  assert.deepEqual(plans, cMatrix(false).map((point, index) => [point, index]));
  const small = timed.slice(0, 11);
  assert.deepEqual(small.map(([point]) => pointId(point)), [
    'private-grant-10x1-original', 'guest-grant-10x1-original', 'public-10x1-original',
    'reactivate-10x1-original', 'regrant-10x1-original', 'join-10x1-original',
    'public-10x100-original', 'public-10x100-at-cutoff', 'public-10x100-over-cutoff',
    'public-10x100-mixed', 'public-10x100-near-all-marked',
  ]);
  assert.ok(small.every(([point, index, pairs], offset) => !point.lifecycle && pairs === 2 && index === offset));
  const full = timed.slice(11);
  assert.deepEqual(full.map(([, index, pairs]) => [index + 1, pairs]), [[21, 1], [25, 1], [26, 1], [27, 1], [28, 1]]);
  assert.ok(full.every(([point, index]) => point === plans[index][0]));
  assert.deepEqual(full.filter(([point]) => point.lifecycle).map(([, index]) => index + 1), [21, 25]);
  assert.equal(rehearsalReads, 3);
});

test('a plan readiness failure blocks A/A and all timed collection', async () => {
  const { run, events, plans, timed } = capture('plan pass requires temporary I/O review');
  await assert.rejects(run, /requires temporary I\/O review/);
  assert.deepEqual(events, ['plan-pass', 'plan-readiness']);
  assert.equal(plans.length, 28);
  assert.deepEqual(timed, []);
});

test('a structural plan failure stops before another point is attempted', async () => {
  const { run, events, plans, timed } = capture(undefined, true, 3);
  await assert.rejects(run, /read plan exceeded a structural limit/);
  assert.deepEqual(events, ['plan-pass']);
  assert.deepEqual(plans.map(([, index]) => index), [0, 1, 2, 3]);
  assert.deepEqual(timed, []);
});

test('failed A/A blocks every timed point and the report', async () => {
  const { run, events, timed } = capture(undefined, false);
  await assert.rejects(run, /A\/A readiness failed/);
  assert.deepEqual(events, ['plan-pass', 'plan-readiness', 'aa']);
  assert.deepEqual(timed, []);
});

test('the phase caps include path setup and cannot extend the fixed rehearsal ceiling', () => {
  const { phasesMs, sumMs, ceilingMs } = rehearsalBudget();
  const min = 60_000;
  assert.deepEqual(Object.fromEntries(Object.entries(phasesMs).map(([phase, ms]) => [phase, ms / min])), {
    plan: 22 * 60, aa: 8 * 60 + 53, small: 23 * 60 + 50, full: 34 * 60 + 30, cleanupReserve: 10,
  });
  assert.equal(sumMs / min, 89 * 60 + 23);
  assert.equal(ceilingMs / min, 48 * 60);
});

test('full-size plan readiness needs a positive initializer margin under the fixed cap in all six arms', () => {
  assert.deepEqual(initializerMarginPoints, ['public-10000x1000-at-cutoff', 'public-10000x1000-over-cutoff', 'public-10000x1000-mixed']);
  const margin = { trackFunctions: 'pl', statementCapMs: 3_000_000, roundTripMs: 2_100_000, remainingLowerBoundMs: 900_000 };
  const margins: InitializerMargins = Object.fromEntries(initializerMarginPoints.map(id => [id, { eager: margin, c: margin }]));
  assert.equal(initializerMarginProblem(margins), undefined);
  const id = initializerMarginPoints[1];
  for (const c of [undefined, { ...margin, trackFunctions: 'none' }, { ...margin, statementCapMs: 3_300_000 },
    { ...margin, roundTripMs: 3_000_000, remainingLowerBoundMs: 0 }]) {
    assert.ok(initializerMarginProblem({ ...margins, [id]: { eager: margin, c } })?.includes(`${id}/c`));
  }
});
