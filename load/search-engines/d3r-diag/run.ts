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
import { cellId, cells, checkPlan, planHashes, schedule, seed } from './plan.ts';
import { preflight } from './preflight.ts';
import { probeProfile } from './probes.ts';
import { withPsql } from './psql.ts';
import { report1394 } from './report-1394.ts';
import { report1395 } from './report-1395.ts';
import { verifyRun } from './run-validity.ts';
import { visibility } from './stats.ts';
import { clean, stableVisibility, validExactness } from './validity.ts';
import { buildPages, checkout, sourcePin } from './variants.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const notice = {label: 'DIAGNOSTIC', 1394: 'NOT EVALUATED', 1395: 'NOT EVALUATED'};
type FrozenCensus = Census & {fixtureHash: string; sourcePin: string; planHashes: typeof planHashes;
  v4: 'eligible' | 'NOT RUN'; feasibility: Awaited<ReturnType<typeof v4Feasibility>>};
type Preparation = {stage: string; status: string; fixtureHash: string; queryHash: string; head: string};

async function main() {
  const {values: options} = parseArgs({options: {
    'check-plan': {type: 'boolean'}, 'dry-run': {type: 'boolean'}, census: {type: 'boolean'},
    preflight: {type: 'boolean'}, run: {type: 'boolean'}, fixture: {type: 'string'}, out: {type: 'string'},
    queries: {type: 'string'}, 'preflight-report': {type: 'string'},
    'plan-1394': {type: 'string'}, 'plan-1395': {type: 'string'},
  }});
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
  const status = (state: string) => ({...notice, stage: mode, status: state, fixtureHash, queryHash, head});
  // The initial artifact survives a process failure or an interrupted run.
  output.save('status.json', status('INVALID'));
  try {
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
      const feasibility = await v4Feasibility(fixture, built, data);
      const v4 = feasibility.every(check => check.ok) ? 'eligible' : 'NOT RUN';
      const frozen: FrozenCensus = {...data, v4, feasibility, fixtureHash, sourcePin, planHashes};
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
    const planned = cells().filter(cell => !data.empty.includes(cell.query) && (data.v4 === 'eligible' || cell.variant !== 'V4'));
    const actualOrder = schedule(planned).map(cycle => cycle.filter(e => e.kind === 'cell' || !data.empty.includes(e.query)));
    output.save('order.json', {seed, queryHash, omittedClasses: data.empty, v4: data.v4, cycles: actualOrder});
    output.save('queries.json', data);

    const context = measurement(fixture, built, data, lock.session, output);
    const controls: ExactnessRecord[] = [];
    let phase: {status: string; reason?: string} = {status: 'NOT RUN'};
    try {
      if (mode === 'preflight') {
        await preflight(context, planned, data);
      } else {
        assert.ok(options['preflight-report'], 'Use --preflight-report with a completed preflight status.json');
        const previous = JSON.parse(readFileSync(options['preflight-report'], 'utf8')) as Preparation;
        assert.deepEqual([previous.stage, previous.status, previous.fixtureHash, previous.queryHash, previous.head],
          ['preflight', 'completed', fixtureHash, queryHash, head], 'Preflight did not pass for these inputs');
        const capacity = cloneCapacity(fixture, fixtureFacts.databaseBytes);
        output.event({kind: 'phase-v-capacity', ...capacity});
        await exactness(fixture, built, data, data.v4 === 'eligible', record => {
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
          data.mQualified, 'W1');
        if (context.checks.every(check => check.ok || check.issue === 1395)) {
          phase = await phaseV(context, fixture, planned, capacity.sufficient, output);
          if (phase.status === 'completed') verifyRun(context, scheduledCells, [], data.mQualified, 'V');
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
    const valid = context.checks.every(check => check.ok);
    if (mode === 'run') {
      output.save('report.json', {label: notice.label, phaseV: phase, valid, omittedClasses: data.empty, v4: data.v4,
        exactness: Object.fromEntries(Object.keys(built).map(variant => [variant, {
          ok: controls.filter(c => c.variant === variant && c.verdict === 'OK').length,
          diff: controls.filter(c => c.variant === variant && c.verdict === 'DIFF').length,
        }])),
        1394: report1394(context.records, controls, context.isolated, context.checks.every(check => check.ok || check.issue === 1395)),
        1395: report1395(context.records, valid)});
    }
    output.save('status.json', status(valid ? 'completed' : 'INVALID'));
    if (!valid) process.exitCode = 1;
  } catch (error) {
    output.event({kind: 'failure', ok: false, message: String(error)});
    output.save('status.json', {...status('INVALID'), error: String(error)});
    throw error;
  }
}

main().catch(error => {
  console.error(String(error));
  process.exitCode = 1;
});
