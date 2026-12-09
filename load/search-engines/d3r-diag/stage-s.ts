import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { command } from '../bench.ts';
import { callerLock } from '../d3r-leak/host.ts';
import { censusFixtureFacts } from './census-sql.ts';
import { ownerSql, readFixture, verifyFixture } from './fixture.ts';
import { cloneCapacity, hostCheck, localDocker } from './host.ts';
import { measurement, type Measurement } from './measurement.ts';
import { outputDirectory } from './output.ts';
import { cellId, cycles, type Cell } from './plan.ts';
import { keyOf } from './records.ts';
import { digest, readStageSBaseline } from './stage-s-baseline.ts';
import { assertAutovacuumDisabled, stageSClone, termReloptions } from './stage-s-clone.ts';
import { stageSExactness } from './stage-s-exactness.ts';
import { stageSPlan, tails, type Tail } from './stage-s-plan.ts';
import { stageSReport, type DecisionTails } from './stage-s-report.ts';
import { matchingCycles, sameVacuumCounts, visibleTail } from './stage-s-validity.ts';
import { visibility, type Visibility } from './stats.ts';
import { v4Availability } from './v4.ts';
import { allPresent, clean, coldReads } from './validity.ts';
import { assertSourceDriftFree, buildPages, checkout, sourcePin } from './variants.ts';

function verifyLevel(context: Measurement, tail: Tail, cells: Cell[]) {
  const phase = `S-${tail}` as const;
  const records = context.records.filter(record => record.phase === phase);
  const expected = Array.from({length: cycles}, (_, index) =>
    cells.flatMap(cell => ['P', 'A'].map(block => `${phase}/${index + 1}/${cellId(cell)}/${block}`))).flat();
  context.check(`No missing or duplicate blocks at T=${tail}`, allPresent(expected, records.map(keyOf)));
  for (const cell of cells) {
    const id = cellId(cell);
    const matches = records.filter(record => cellId(record.cell) === id);
    const prod = matches.filter(record => record.block === 'P');
    const analyzed = matches.filter(record => record.block === 'A');
    context.check(`Sample counts ${phase}/${id}`, prod.every(record => record.data.production.length === 4) &&
      analyzed.every(record => record.data.cold?.outcome === 'completed'));
    const observed = analyzed.map(record => record.data.cold?.facts?.counters);
    context.check(`Counters across cycles ${phase}/${id}`, matchingCycles(observed), observed);
    for (const [block, reads] of [
      ['P', prod.map(record => record.data.production[0].stats.sharedRead)],
      ['A', analyzed.map(record => record.data.cold?.facts?.sharedReads ?? 0)],
    ] as const) {
      context.check(`Cold shared read blocks ${phase}/${id}/${block}`, coldReads(reads), reads);
    }
  }
}

function checkSnapshot(context: Measurement, tail: Tail, zeroPages: number, before: Visibility, after: Visibility) {
  context.check(`Visibility map vs appended pages at T=${tail}`, visibleTail(tail, zeroPages, after),
    {zeroPages, ...after});
  context.check(`Vacuum counts stable at T=${tail}`, sameVacuumCounts(before, after), {before, after});
}

type Options = {fixture?: string; out?: string; 'baseline-run'?: string; 'dry-run'?: boolean; 'check-plan'?: boolean};

export async function stageS(options: Options, decisionTails?: DecisionTails) {
  const plan = stageSPlan();
  if (options['dry-run'] || options['check-plan']) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  assert.ok(options.fixture && options.out && options['baseline-run'], 'Use --stage-s --fixture --out --baseline-run');
  const output = outputDirectory(options.out);
  const notice = {label: 'DIAGNOSTIC', stage: 'Stage S', evidence: false};
  const finish = (status: 'completed' | 'NOT RUN' | 'INVALID', fields: {
    r1?: string; recommendation?: string | null; reason?: string; error?: string;
  } = {}, details: object = {}) => {
    output.save('status.json', {...notice, status, ...fields});
    output.save('report.json', {...notice, status, ...fields, ...details});
  };
  finish('INVALID');
  try {
    assertSourceDriftFree();
    output.save('plan.json', plan);
    const fixtureHash = digest(readFileSync(options.fixture, 'utf8'));
    const head = command('git', ['-C', checkout, 'rev-parse', 'HEAD']);
    const {census, order, baseline, fixtureVisibility, inputs} = readStageSBaseline(options['baseline-run'], fixtureHash, head);
    output.save('inputs.json', inputs);
    output.save('order.json', {levels: tails, cycles: order});
    const fixture = readFixture(options.fixture);
    localDocker();
    const lock = callerLock();
    const host = hostCheck(fixture, lock.session);
    output.event({kind: 'host', at: 'start', ...host, ok: clean(host)});
    assert.ok(clean(host), 'Host check failed; see events.ndjson');
    const facts = verifyFixture(fixture);
    output.save('fixture.json', {head, fixtureHash, sourcePin, ...facts});
    const capacity = cloneCapacity(fixture, facts.databaseBytes);
    output.event({kind: 'stage-s-capacity', ...capacity});
    if (!capacity.sufficient) return finish('NOT RUN', {reason: 'Free disk below 1.5× database size plus 50 GB'}, {capacity});

    assert.equal(facts.settings.server_version_num, '180007', 'Stage S requires PostgreSQL 18.7');
    assert.equal(ownerSql(fixture, 'SHOW data_checksums;'), 'on', 'Stage S requires data_checksums=on');
    assert.deepEqual(censusFixtureFacts(fixture), census.facts, 'The W1 fixture dimensions differ from the baseline');
    const start = visibility(fixture);
    assert.deepEqual(start, fixtureVisibility, 'The W1 fixture visibility or vacuum counts differ from the baseline');
    const pages = buildPages();
    for (const cell of order[0]) output.text(`${cell.variant}.sql`, pages[cell.variant]);
    const levelCensus = structuredClone(census);
    const context = measurement(fixture, pages, levelCensus, lock.session, output, v4Availability(() => {}));
    try {
      const clone = stageSClone(fixture, output.event, undefined, (signal, errors) => {
        try {
          context.restore();
        } catch (error) {
          errors.push(`PostgreSQL settings restore failed: ${String(error)}`);
        }
        finish('INVALID', {error: [`Interrupted by ${signal}`, ...errors].join('. ')});
      });
      try {
        await measureTails(context, clone, pages, levelCensus, order);
      } catch (error) {
        clone.dropAfterFailure(error);
      }
      clone.drop();
    } finally {
      try {
        context.restore();
      } finally {
        const end = visibility(fixture);
        context.check('W1 fixture visibility remained unchanged',
          end.pages === start.pages && end.allVisible === start.allVisible && sameVacuumCounts(start, end),
          {start, end}, false);
        context.host('Stage S end', false);
        output.save('validity.json', context.checks);
      }
    }
    assert.ok(context.checks.every(check => check.ok), 'Stage S validity failed; see validity.json');
    const report = stageSReport(order[0], context.records, baseline, decisionTails);
    finish('completed', {r1: report.r1, recommendation: report.recommendation}, report);
  } catch (error) {
    finish('INVALID', {error: String(error)});
    throw error;
  }
}

async function measureTails(context: Measurement, clone: ReturnType<typeof stageSClone>,
  pages: ReturnType<typeof buildPages>, census: Parameters<typeof stageSExactness>[2], order: Cell[][]) {
  context.host('Stage S clone vacuum');
  clone.vacuum();
  const zero = visibility(clone.target);
  let previous: Tail = 0;
  for (const tail of tails) {
    context.host(`Stage S setup T=${tail}`);
    clone.append(previous, tail);
    previous = tail;
    assertAutovacuumDisabled(termReloptions(clone.target));
    const before = visibility(clone.target);
    checkSnapshot(context, tail, zero.pages, zero, before);
    await stageSExactness(clone.target, pages, census, order[0], tail, context.check);
    for (const [index, cycle] of order.entries()) {
      context.host(`Stage S T=${tail} cycle ${index + 1}`);
      for (const cell of cycle) {
        for (const block of ['P', 'A'] as const) await context.measure(cell, block, index + 1, `S-${tail}`, clone.target);
      }
      checkSnapshot(context, tail, zero.pages, before, visibility(clone.target));
    }
    verifyLevel(context, tail, order[0]);
  }
}
