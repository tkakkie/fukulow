import assert from 'node:assert/strict';
import { test } from 'node:test';
import { full, modelLabel, queries, sampleSeconds, stages } from './design.ts';
import { plannedSlot } from './model-schedule.ts';
import { modelTiming } from './model-timing.ts';
import { report, reportText, type Evidence, type Exit } from './report.ts';
import { runStages, snapshots } from './sequence.ts';

const exit: Exit = {cleanupVerified: true, hostBusy: true, idle: true, interrupted: false};
function sampleWindow(seconds: number) {
  const size = seconds / sampleSeconds;
  return {
    samples: Array.from({length: size + 1}, (_, index) => ({
      second: sampleSeconds * index, startedMs: 1000 * sampleSeconds * index,
      completedMs: 1000 * sampleSeconds * index + 1,
    })),
    intervals: Array.from({length: size}, () => ({operations: 5, walBytes: 20, walBytesPerOperation: 4})),
  };
}

function evidence(smoke = false): Evidence {
  const accepted = smoke ? 1 : 180_000;
  const population = full.rows + accepted;
  const edit = Math.floor(population / 10), remove = Math.floor(population / 20);
  const counts = {edit, delete: remove, total: edit + remove};
  const termCheck = {equal: true, actualMessages: population, checked: population, expectedTermRows: 300, termRows: 300,
    mismatches: 0, deletedTermRows: 0};
  const identity = {commit: 'run', manifest: 'manifest', productCommit: 'product', images: {pg: 'pg', app: 'app', k6: 'k6'},
    tables: {}, settingsHash: 'settings', settings: {}, seed: full.seed};
  return {
    initial: identity, final: structuredClone(identity), backfillVerified: true,
    send: {accepted, sustained: smoke ? null : true, step: undefined},
    model: {label: modelLabel, seed: full.seed, population, planned: counts, achieved: {...counts},
      dispatchOriginUs: smoke ? null : 0,
      dispatchUs: smoke ? [] : Array.from({length: counts.total}, (_, i) => plannedSlot(i, counts.total) * 20_000),
      achievedPerSecond: smoke ? null : counts.total / full.modelSeconds,
      plannedPerSecond: smoke ? null : counts.total / full.modelSeconds},
    checks: {W1: {...termCheck}, [modelLabel]: {...termCheck}},
    snapshots: snapshots.map(id => ({
      id, sample: {bytes: {heap: 10, lookup: 20}}, physical: {allVisibleShare: 0.5},
      search: smoke ? {untimedQueries: queries.map(([query]) => query)} : {
        latencies: queries.map(([query]) => ({query, n: 100, p95: 800})),
        plans: queries.map(([query]) => ({query, lookupExecuted: true, lookupHeapFetches: [10]})),
        worstP95Ms: 800,
      },
    })) as unknown as Evidence['snapshots'],
    windows: {W1: sampleWindow(full.sendSeconds), [modelLabel]: sampleWindow(full.modelSeconds),
      'W3 IDLE': sampleWindow(full.idleSeconds), 'W3 VACUUM': {...sampleWindow(0), seconds: 20},
      'W3 REINDEX': {...sampleWindow(300), seconds: 350}} as Evidence['windows'],
    progress: Object.fromEntries(runStages.map(stage => [stage, 'COMPLETE'])),
    errors: [],
  };
}

test('Phase A reports all snapshots even when p95 exceeds the Phase B proposal', () => {
  const result = report('formal', full.rows, evidence(), exit);
  assert.equal(result.status, stages.formal);
  assert.deepEqual(result.snapshotted.map(item => item.id), [...snapshots]);
  assert.equal(result.snapshotted[0].p95Ms, 800);
  assert.deepEqual(result.findings, []);
  assert.doesNotMatch(JSON.stringify(result), /\b(?:PASS|FAIL)\b/);
});

test('W1 term mismatch is a defect and W2 mismatch invalidates the MODEL only', () => {
  const values = evidence();
  values.checks!.W1!.equal = false;
  values.checks!.W1!.mismatches = 1;
  values.checks![modelLabel]!.equal = false;
  values.checks![modelLabel]!.deletedTermRows = 1;
  const result = report('formal', full.rows, values, exit);
  assert.equal(result.status, stages.formal);
  assert.deepEqual(result.findings, ['W1 DEFECT: real Send term inconsistency', 'W2 MODEL INVALID']);
});

test('a completed rehearsal stays INVALID when W1 Sends are unsustained', () => {
  const values = evidence();
  values.send!.sustained = false;
  const result = report('rehearsal', full.rows, values, exit);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.invalid, ['W1 Send not sustained under S1']);
});

test('missing W1 drop telemetry is descriptive and leaves a sustained run valid', () => {
  const values = evidence();
  values.send!.dropTelemetry = {artifact: null, summaryDropped: 0, recordedDropped: 0, skippedLines: 0,
    readError: 'missing input', writeError: 'could not save W1 series', dropBuckets: []};
  const result = report('formal', full.rows, values, exit);
  assert.equal(result.status, stages.formal);
  assert.deepEqual(result.send?.dropTelemetry, values.send!.dropTelemetry);
});

test('W2 MODEL timing rolls up as a diagnostic and has no effect on completion or validity', () => {
  const values = evidence();
  const baseline = report('rehearsal', full.rows, values, exit);
  const timing = modelTiming(1000, full.modelSeconds, full.modelSessions);
  timing.dispatch('Delete', 300_970, 301_000)(301_100);
  timing.dispatch('Delete', 302_000, 302_050)(302_250);
  values.modelTiming = timing.finish(3_601_000);
  const result = report('rehearsal', full.rows, values, exit);
  const diagnostic = result.modelTimingDiagnostic!;
  assert.equal(result.status, baseline.status);
  assert.deepEqual(result.invalid, baseline.invalid);
  assert.deepEqual(result.findings, baseline.findings);
  assert.deepEqual(result.execution, baseline.execution);
  assert.deepEqual(result.model, baseline.model);
  assert.equal(diagnostic.intervals.length, 12);
  assert.equal(diagnostic.intervals[0].operations.Delete.count, 0);
  assert.deepEqual(diagnostic.intervals[1], {fromSecond: 300, toSecond: 600, saturatedMs: 0, operations: {
    Edit: {count: 0, peakLatencyP95Ms: null, maxLatencyMs: null, peakLatenessP95Ms: null, maxLatenessMs: null},
    Delete: {count: 2, peakLatencyP95Ms: 200, maxLatencyMs: 200, peakLatenessP95Ms: 50, maxLatenessMs: 50},
  }});
  const text = reportText(result, '/evidence/report.json');
  assert.match(text, /W2 MODEL DIAGNOSTIC \(16 sessions, 3600\.0 of 3600 s observed\)/);
  assert.match(text, /300–600 s.*Delete 2 ops, latency p95\/max 200\.0\/200\.0 ms, lateness p95\/max 50\.0\/50\.0 ms/);

  values.model!.achieved.delete--;
  values.model!.achieved.total--;
  values.model!.dispatchUs.pop();
  const incomplete = report('rehearsal', full.rows, values, exit);
  assert.equal(incomplete.status, 'INVALID');
  assert.deepEqual(incomplete.invalid, ['Missing or incomplete W2 MODEL workload evidence']);
  assert.deepEqual(incomplete.modelTimingDiagnostic, diagnostic);
});

test('an aborted W1 Search reports later stages as NOT RUN in JSON and text', () => {
  const values = evidence();
  const reason = 'W1 snapshot: warm-up space1 sweep 1: execute page: psql SQLSTATE 57014 (statement_timeout)';
  values.progress = {'W0 Search': 'COMPLETE', 'W1 Sends': 'COMPLETE', 'W1 Search': 'RUNNING'};
  values.errors = [reason];
  values.send!.sustained = false;
  values.snapshots.length = 1;
  delete values.checks;
  delete values.model;
  delete values.final;
  const result = report('rehearsal', full.rows, values, exit);
  assert.equal(result.status, 'INVALID');
  assert.ok(result.invalid.includes('W1 Send not sustained under S1'));
  assert.ok(!result.invalid.includes('Missing run identity'));
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.execution[2], {stage: 'W1 Search', status: 'ABORTED', reason});
  assert.deepEqual(result.execution.slice(3), runStages.slice(3).map(stage => ({stage, status: 'NOT RUN', reason})));
  const lines = reportText(result, '/evidence/report.json').split('\n');
  assert.ok(lines.includes(`W2 MODEL NOT RUN: ${reason}`));
  assert.ok(lines.includes(`Final identity NOT RUN: ${reason}`));
  assert.ok(!lines.includes('W2 MODEL INVALID'));
});

test('formal reports every prerequisite failure explicitly', () => {
  const checks: (readonly [RegExp, (values: Evidence, state: Exit) => void])[] = [
    [/Missing run identity/, values => { delete values.final; }],
    ...(['commit', 'manifest', 'settingsHash'] as const).map(key =>
      [/identity mismatch/, (values: Evidence) => { values.final![key] = 'different'; }] as const),
    [/identity mismatch/, values => { values.final!.images.app = 'different'; }],
    [/identity mismatch/, values => { values.final!.seed++; }],
    [/Backfill verification/, values => { values.backfillVerified = false; }],
    [/not sustained/, values => { values.send!.sustained = false; }],
    [/Missing W1 Send/, values => { delete values.send; }],
    [/Missing snapshot/, values => { values.snapshots.pop(); }],
    [/Missing 5-minute evidence for W3 IDLE/, values => { values.windows['W3 IDLE']!.samples.pop(); }],
    [/missing or other work/, (_values, state) => { state.idle = false; }],
    [/HOST-BUSY/, (_values, state) => { state.hostBusy = false; }],
    [/Cleanup unverified/, (_values, state) => { state.cleanupVerified = false; }],
    [/Run interrupted/, (_values, state) => { state.interrupted = true; }],
    [/MODEL workload evidence/, values => { values.model!.achieved.edit--; }],
    [/Missing term consistency/, values => { delete values.checks!.W1; }],
  ];
  for (const [reason, change] of checks) {
    const values = evidence(), state = {...exit};
    change(values, state);
    const result = report('formal', full.rows, values, state);
    assert.equal(result.status, 'INVALID');
    assert.match(result.invalid.join('\n'), reason);
  }
});

test('smoke and rehearsal labels never confer evidence', () => {
  assert.equal(report('smoke', full.rows, evidence(true), {...exit, hostBusy: null, idle: null}).status, stages.smoke);
  assert.equal(report('rehearsal', full.rows, evidence(), exit).status, stages.rehearsal);
});

test('W2 rate evidence is mandatory and a cap violation invalidates the run', () => {
  const values = evidence();
  values.model!.dispatchUs[0] = 4000;
  const result = report('rehearsal', full.rows, values, exit);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.invalid, ['Missing or invalid W2 MODEL dispatch rate evidence']);
});

test('PostgreSQL diagnostic failures have no effect on rehearsal validity', () => {
  const values = evidence();
  values.windows.W1!.diagnostics = {status: 'connection or query failed', recorded: 3, skipped: 0};
  values.windows[modelLabel]!.diagnostics = {status: 'artifact I/O failed', recorded: 0, skipped: 0};
  const result = report('rehearsal', full.rows, values, exit);
  assert.equal(result.status, stages.rehearsal);
  assert.deepEqual(result.invalid, []);
  assert.equal(result.windows.W1!.diagnostics!.recorded, 3);
});
