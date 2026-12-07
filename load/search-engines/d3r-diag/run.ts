import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { command } from '../bench.ts';
import { callerLock } from '../d3r-leak/host.ts';
import { census, queryAt, type Census } from './census.ts';
import { exactness, v4Feasibility, type ExactnessRecord } from './exactness.ts';
import { readFixture, verifyFixture } from './fixture.ts';
import { cloneCapacity, hostCheck, localDocker } from './host.ts';
import { measurement } from './measurement.ts';
import { outputDirectory } from './output.ts';
import { phaseV } from './phase-v.ts';
import { cellId, cells, checkPlan, fixtureLimitations, planHashes, schedule, seed } from './plan.ts';
import { preflight } from './preflight.ts';
import { probeProfile } from './probes.ts';
import { withPsql } from './psql.ts';
import { report1394 } from './report-1394.ts';
import { report1395 } from './report-1395.ts';
import { verifyRun } from './run-validity.ts';
import { checkedSession, sessionStatus } from './session-status.ts';
import { stageS } from './stage-s.ts';
import type { DecisionTails } from './stage-s-report.ts';
import { visibility } from './stats.ts';
import { v4Availability, type V4Status } from './v4.ts';
import { clean, stableVisibility, validExactness } from './validity.ts';
import { assertSourceDriftFree, buildPages, checkout, sourcePin } from './variants.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const notice = {label: 'DIAGNOSTIC', 1394: 'NOT EVALUATED', 1395: 'NOT EVALUATED'};
type FrozenCensus = Census & {fixtureHash: string; sourcePin: string; planHashes: typeof planHashes;
  v4: V4Status['status']; v4Disposition?: V4Status; feasibility: Awaited<ReturnType<typeof v4Feasibility>>};
type Preparation = {stage: string; status: string; fixtureHash: string; queryHash: string; head: string; v4Disposition?: V4Status};

function readDecisionTails(value: string | undefined): DecisionTails | undefined {
  if (value === undefined) return undefined;
  const message = 'Use --decision-tails T_D0,T_candidate with two positive integers';
  assert.match(value, /^\d+,\d+$/, message);
  const [T_D0, T_candidate] = value.split(',').map(Number);
  assert.ok([T_D0, T_candidate].every(tail => Number.isSafeInteger(tail) && tail > 0), message);
  return {T_D0, T_candidate};
}

async function main() {
  const {values: options} = parseArgs({options: {
    'check-plan': {type: 'boolean'}, 'dry-run': {type: 'boolean'}, census: {type: 'boolean'},
    preflight: {type: 'boolean'}, run: {type: 'boolean'}, fixture: {type: 'string'}, out: {type: 'string'},
    queries: {type: 'string'}, 'preflight-report': {type: 'string'},
    'plan-1394': {type: 'string'}, 'plan-1395': {type: 'string'},
    'stage-s': {type: 'boolean'}, 'baseline-run': {type: 'string'}, 'decision-tails': {type: 'string'},
  }});
  if (options['stage-s']) {
    assert.ok(!options.census && !options.preflight && !options.run, 'Stage S is a separate mode');
    return stageS(options, readDecisionTails(options['decision-tails']));
  }
  if (options['check-plan'] || options['dry-run']) {
    const plan = checkPlan();
    for (const issue of [1394, 1395] as const) {
      const file = options[`plan-${issue}`];
      if (file) assert.equal(sha(readFileSync(file, 'utf8')), planHashes[issue], `The #${issue} plan bytes differ`);
    }
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const stage = (['census', 'preflight', 'run'] as const).filter(name => options[name]);
  assert.equal(stage.length, 1, 'Select one stage: --census, --preflight or --run');
  assert.ok(options.fixture && options.out, 'Use --fixture and --out');
  const mode = stage[0];
  const output = outputDirectory(options.out);
  let fixtureHash = '';
  let head = '';
  let queryHash = '';
  const v4 = v4Availability(disposition => output.event({kind: 'variant-exclusion', variant: 'V4', ...disposition}));
  const status = (state: string) => ({
    ...notice, stage: mode, status: state, fixtureHash, queryHash, head, v4Disposition: v4.status,
  });
  const failed = sessionStatus(false, false);
  const failedRun = {...failed, ...failed.issueValidity};
  // The initial artifact survives a process failure or an interrupted run.
  output.save('status.json', {...status('INVALID'), ...(mode === 'run' ? failedRun : {})});
  try {
    assertSourceDriftFree();
    output.save('plan.json', checkPlan());
    fixtureHash = sha(readFileSync(options.fixture, 'utf8'));
    head = command('git', ['-C', checkout, 'rev-parse', 'HEAD']);
    const fixture = readFixture(options.fixture);
    localDocker();
    const lock = callerLock();
    const initialHost = hostCheck(fixture, lock.session);
    output.event({kind: 'host', at: 'start', ok: clean(initialHost), ...initialHost});
    assert.ok(clean(initialHost), 'Host check failed; see events.ndjson');
    const built = buildPages();
    for (const [variant, sql] of Object.entries(built)) output.text(`${variant}.sql`, sql);
    const fixtureFacts = verifyFixture(fixture);
    output.save('fixture.json', {head, fixtureHash, sourcePin, ...fixtureFacts});
    const start = visibility(fixture);
    output.event({kind: 'visibility', at: 'start', ...start});

    if (mode === 'census') {
      const data = await census(fixture);
      const feasibility = await v4Feasibility(fixture, built, data, v4);
      if (v4.eligible && feasibility.some(check => !check.ok)) {
        v4.exclude({status: 'NOT RUN', reason: 'V4 driver differs from V1 in the census'});
      }
      const frozen: FrozenCensus = {...data, v4: v4.status.status, v4Disposition: v4.status,
        feasibility, fixtureHash, sourcePin, planHashes};
      output.save('queries.json', frozen);
      assert.ok(feasibility.every(check => check.expected === check.v1), 'Census winner differs from V1 SQL');
      const end = visibility(fixture);
      const good = stableVisibility(start, end);
      output.event({kind: 'visibility', at: 'end', ok: good, ...end});
      assert.ok(good, 'Visibility map or vacuum counters changed during census');
      assert.ok(!data.empty.length, `No qualifying query for: ${data.empty.join(', ')} (see queries.json)`);
      output.save('status.json', status('completed'));
      return;
    }

    assert.ok(options.queries, 'Use --queries with the frozen census queries.json');
    const queryText = readFileSync(options.queries, 'utf8');
    queryHash = sha(queryText);
    const data = JSON.parse(queryText) as FrozenCensus;
    assert.equal(data.fixtureHash, fixtureHash, 'Fixture inputs differ from census');
    assert.equal(data.sourcePin, sourcePin);
    assert.deepEqual(data.planHashes, planHashes);
    assert.ok(data.feasibility.every(check => check.expected === check.v1));
    assert.equal(data.v4, data.feasibility.every(check => check.ok) ? 'eligible' : 'NOT RUN');
    if (data.v4 === 'NOT RUN') {
      const disposition = data.v4Disposition;
      v4.exclude(disposition?.status === 'NOT RUN' ? disposition : {status: 'NOT RUN', reason: 'Excluded by census feasibility'});
    }
    if (mode === 'run') {
      assert.ok(options['preflight-report'], 'Use --preflight-report with a completed preflight status.json');
      const previous = JSON.parse(readFileSync(options['preflight-report'], 'utf8')) as Preparation;
      assert.deepEqual([previous.stage, previous.status, previous.fixtureHash, previous.queryHash, previous.head],
        ['preflight', 'completed', fixtureHash, queryHash, head], 'Preflight did not pass for these inputs');
      if (v4.eligible && previous.v4Disposition?.status === 'NOT RUN') v4.exclude(previous.v4Disposition);
    }
    const planned = cells().filter(cell => !data.empty.includes(cell.query) && (v4.eligible || cell.variant !== 'V4'));
    const actualOrder = schedule(planned).map(cycle => cycle.filter(e => e.kind === 'cell' || !data.empty.includes(e.query)));
    output.save('order.json', {seed, queryHash, omittedClasses: data.empty, v4: v4.status.status, cycles: actualOrder});
    output.save('queries.json', data);

    const context = measurement(fixture, built, data, lock.session, output, v4);
    const controls: ExactnessRecord[] = [];
    let phase: {status: string; reason?: string} = {status: 'NOT RUN'};
    try {
      if (mode === 'preflight') {
        await preflight(context, planned, data);
      } else {
        const capacity = cloneCapacity(fixture, fixtureFacts.databaseBytes);
        output.event({kind: 'phase-v-capacity', ...capacity});
        await exactness(fixture, built, data, v4, record => {
          controls.push(record);
          output.event({kind: 'exactness', ...record, ok: validExactness(record)});
        });
        for (const [index, cycle] of actualOrder.entries()) {
          const number = index + 1;
          context.host(`W1 cycle ${number}`);
          for (const entry of cycle) {
            if (entry.kind === 'selection') {
              await context.coldSelection(entry.query, number);
              continue;
            }
            const {cell} = entry;
            await context.measure(cell, 'P', number, 'W1');
            if (cell.a) await context.measure(cell, 'A', number, 'W1');
            if (cell.t1395) await context.measure(cell, 'T', number, 'W1');
          }
          await context.verifyCensus(planned, number);
        }
        await withPsql(fixture, async query => {
          for (const cell of planned.filter(c => c.t1395)) {
            assert.ok(cell.variant === 'V1' || cell.variant === 'Vf');
            const profile = await probeProfile(query, fixture, built, queryAt(data, cell.query, cell.scope), cell.variant);
            output.event({kind: 'probe-profile', id: cellId(cell), ...profile});
          }
        });
        const requiredFingerprints = ['T1-224-V1', 'T4a-224-V1', 'L1-224-V1', 'T4a-1-V1', 'T1-224-V0', 'L1-224-V0'];
        context.check('All V0 and V1 historical fingerprint anchors measured',
          requiredFingerprints.every(id => planned.some(cell => cellId(cell) === id)), requiredFingerprints, false);
        const scheduledCells = actualOrder.map(cycle => cycle.filter(entry => entry.kind === 'cell'));
        verifyRun(context, scheduledCells, ['T1', 'L1'].filter(id => !data.empty.some(empty => id === empty)),
          data.mQualified, 'W1', v4.eligible);
        if (checkedSession(context.checks).issueValidity[1394] === 'VALID') {
          phase = await phaseV(context, fixture, planned, capacity.sufficient, output);
          if (phase.status === 'completed') verifyRun(context, scheduledCells, [], data.mQualified, 'V', v4.eligible);
        }
      }
    } finally {
      try {
        context.restore();
        const end = visibility(fixture);
        context.check('Visibility map and vacuum counts are stable', stableVisibility(start, end), {start, end}, false);
        context.host('end', false);
      } finally {
        output.save('validity.json', context.checks);
      }
    }
    const summary = checkedSession(context.checks);
    if (mode === 'run') {
      const issue1394 = report1394(context.records, controls, context.isolated, summary.issueValidity[1394] === 'VALID',
        data.empty, v4.status);
      const issue1395 = report1395(context.records, summary.issueValidity[1395] === 'VALID');
      output.save('report.json', {label: notice.label, ...summary, phaseV: phase, omittedClasses: data.empty,
        v4: v4.status.status, v4Disposition: v4.status,
        exactness: Object.fromEntries(Object.keys(built).map(variant => [variant,
          variant === 'V4' && !v4.eligible ? v4.status : {
            ok: controls.filter(c => c.variant === variant && c.verdict === 'OK').length,
            diff: controls.filter(c => c.variant === variant && c.verdict === 'DIFF').length,
          }])),
        1394: issue1394, 1395: issue1395});
      output.save('status.json', {...status(summary.status), ...summary, 1394: issue1394.verdict, 1395: issue1395.verdict});
    } else {
      output.save('status.json', status(summary.status));
    }
    process.exitCode = summary.exitCode;
  } catch (error) {
    const message = String(error);
    output.event({kind: 'failure', status: 'INVALID', ok: false, message});
    output.save('status.json', {...status('INVALID'), ...(mode === 'run' ? failedRun : {}), error: message});
    if (mode === 'run') {
      output.save('report.json', {label: notice.label, ...failed,
        1394: {verdict: failed.issueValidity[1394], fixtureLimitations: fixtureLimitations[1394]},
        1395: {verdict: failed.issueValidity[1395], fixtureLimitations: fixtureLimitations[1395]},
        v4Disposition: v4.status, error: message});
    }
    throw error;
  }
}

main().catch(error => {
  console.error(String(error));
  process.exitCode = 1;
});
