import type { Block, Sample } from './blocks.ts';
import { queryAt, type Census } from './census.ts';
import type { Counters } from './fixture.ts';
import type { ColdProof } from './host.ts';
import { hasAbsence } from './joint-pages.ts';
import { type JointCell, jointCells, jointId } from './joint-plan.ts';
import { jointShape } from './joint-shape.ts';
import { cycles } from './plan.ts';
import { all, type Gate, type Timed, type Timings } from './joint-verdict.ts';
import { allPresent, coldReads, equalCounters, positiveIo, provenCold } from './validity.ts';

export type JointBlock = {cell: JointCell; cycle: number; block: 'P' | 'T'; data: Block['result']; proof: ColdProof};
const key = ({cell, cycle, block}: Pick<JointBlock, 'cell' | 'cycle' | 'block'>) => `${jointId(cell)}/${cycle}/${block}`;
const elapsed = (value: number | null | undefined): value is number =>
  value != null && Number.isFinite(value) && value >= 0;
const positive = (value: number | null | undefined) => elapsed(value) && value > 0;
const planSlot = (sample: Sample, block: 'P' | 'T') => sample.outcome === 'completed' ?
  !!sample.explain && elapsed(sample.explain['Execution Time']) :
  block === 'P' ? sample.outcome === 'search_timeout' && positive(sample.ms) :
    sample.outcome === '> 60 s' && positive(sample.guardElapsedMs);
const productionSlot = (sample: Sample) =>
  elapsed(sample.ms) && (sample.outcome === 'completed' || sample.outcome === 'search_timeout' && sample.ms > 0);

const fractional = (time: string) => (time.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0');
export const jointCold = (proof: ColdProof, postmaster: string) =>
  proof.untouched === true && provenCold(proof, postmaster) && fractional(proof.postmaster!) === fractional(postmaster);

function blockSlots({cell, block, data}: JointBlock) {
  const warm = block === 'T' || cell.p1394 ? 3 : 0;
  if (data.warmOff.length !== warm || !Array.from(data.warmOff).every(sample => sample && planSlot(sample, block)) ||
      data.selection !== undefined) return false;
  if (block === 'P') return data.production.length === 4 &&
    Array.from(data.production).every(sample => sample && productionSlot(sample)) && !data.cold && !data.warmOn;
  return data.production.length === 0 && !!data.cold && planSlot(data.cold, 'T') &&
    !!data.warmOn && planSlot(data.warmOn, 'T');
}

const warmTime = (sample: Sample): Timed => ({
  ms: sample.explain?.['Execution Time'] ?? sample.guardElapsedMs ?? sample.ms!,
  censored: sample.outcome !== 'completed',
});

export function observeJoint(records: JointBlock[], census: Census, expected: Record<string, Counters>,
  schedule = jointCells) {
  const errors: string[] = [];
  const timestamps = new Set<string>();
  const cells = [];
  const timings: Record<string, Timings> = {};
  const required = schedule.flatMap(cell => Array.from({length: cycles}, (_, i) =>
    (['P', 'T'] as const).map(block => key({cell, cycle: i + 1, block}))).flat());
  if (!allPresent(required, records.map(key))) return {errors: ['Missing, unexpected or duplicate block'], timings, cells: []};

  for (const cell of schedule) {
    const id = jointId(cell);
    const runs = records.filter(record => jointId(record.cell) === id).sort((a, b) => a.cycle - b.cycle);
    const prod = runs.filter(r => r.block === 'P');
    const diag = runs.filter(r => r.block === 'T');
    for (const record of runs) {
      const {block, data, proof} = record;
      const slot = key(record);
      if (record.cell.p1394 !== cell.p1394 || !blockSlots(record)) errors.push(`Missing or invalid sample slot: ${slot}`);
      const expectedPlans = block === 'T' ? 5 : cell.p1394 ? 7 : 4;
      const completed = [...data.production, ...data.warmOff, data.warmOn, data.cold].filter(s => s?.outcome === 'completed').length;
      if (data.prepared.custom !== 0 || !Number.isSafeInteger(data.prepared.generic) ||
          data.prepared.generic < completed || data.prepared.generic > expectedPlans) errors.push(`Prepared plan drift: ${slot}`);
      const identity = `${Date.parse(data.postmaster)}/${fractional(data.postmaster)}`;
      if (!jointCold(proof, data.postmaster) || timestamps.has(identity)) errors.push(`Failed cold proof: ${slot}`);
      timestamps.add(identity);
      if (data.cold && !positiveIo(data.cold)) errors.push(`Missing cold read time: ${slot}`);
    }
    for (const [block, reads] of [
      ['P', prod.map(r => r.data.production[0]?.stats.sharedRead ?? 0)],
      ['T', diag.map(r => r.data.cold?.facts?.sharedReads ?? r.data.cold?.stats.sharedRead ?? 0)],
    ] as const) {
      if (reads.length !== 3 || !reads.every(Number.isSafeInteger) || !coldReads(reads)) {
        errors.push(`Failed cold shared-read proof: ${id}/${block} [${reads}]`);
      }
    }
    if (runs.some(record => record.cell.p1394 !== cell.p1394 || !blockSlots(record))) continue;
    const production = prod.flatMap(r => r.data.production.map(s => ({ms: s.ms!, censored: s.outcome !== 'completed'})));
    timings[id] = {production, cold: production.filter((_, i) => i % 4 === 0),
      warm: (cell.p1394 ? prod : diag).flatMap(r => r.data.warmOff.map(warmTime))};

    const datum = queryAt(census, cell.query, cell.scope);
    const omitted = datum.ranked.length === 8 ? datum.grams.filter(gram => !datum.ranked.includes(gram)) : [];
    const shouldSkip = hasAbsence(cell.variant) && omitted.some(gram => datum.counts[gram] === 0);
    const observed = runs.flatMap(({data, block, cycle}) => [data.cold, ...data.warmOff, data.warmOn].flatMap((sample, position) =>
      sample?.explain ? [{block, cycle, position,
        ...jointShape(sample.explain, cell.variant, shouldSkip, omitted.length, cell.scope)}] : []));
    const counters = observed.at(0)?.counters;
    const stable = observed.every(({counters: c}) => equalCounters(c, counters) && c.absenceSeeks === counters?.absenceSeeks);
    const countCoverage = diag.every(({data}) => !!data.cold?.explain &&
      [data.warmOn, ...data.warmOff].some(sample => !!sample?.explain));
    const a3: Gate = !stable ? 'FAIL' : countCoverage ? 'PASS' : 'NOT DECIDABLE';
    const shapeErrors = [...new Set(observed.flatMap(facts => facts.errors))];
    if (expected[id] && (!observed.length || observed.some(facts => !equalCounters(expected[id], facts.counters)))) {
      errors.push(`Historical fingerprint drift or missing evidence: ${id}`);
    }
    const singleton = !hasAbsence(cell.variant) && cell.variant !== 'V2' ||
      datum.ranked.length !== 1 || observed.every(facts => facts.counters.selection === 0);
    const planCheck: Gate = shapeErrors.length || !singleton ? 'FAIL' : observed.length ? 'PASS' : 'NOT DECIDABLE';
    cells.push({id, arm: cell.variant, a3, planCheck, shapeErrors, planAndCounters: all([a3, planCheck]), counters, observed,
      complete: production.filter(s => !s.censored).length});
  }
  return {errors, timings, cells};
}
