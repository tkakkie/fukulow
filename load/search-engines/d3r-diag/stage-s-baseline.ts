import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Census } from './census.ts';
import type { Counters } from './fixture.ts';
import { cellId, cells, cycles, planHashes } from './plan.ts';
import { keyOf, summarize, type CellRun } from './records.ts';
import { stageSOrder, type RiskRow } from './stage-s-plan.ts';
import { fixtureFingerprint } from './stage-s-validity.ts';
import type { Visibility } from './stats.ts';
import { allPresent, equalCounters, fingerprintV1 } from './validity.ts';
import { risk } from './verdict-1395.ts';
import { sourcePin } from './variants.ts';

export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
type IssueReport = {label: string; issueValidity: Record<number, string>;
  1395: {verdict: string; tables: (RiskRow & {counters: Counters | null})[]}};
type Status = {stage: string; status: string; head: string; fixtureHash: string; queryHash: string};
type FrozenCensus = Census & {fixtureHash: string; sourcePin: string; planHashes: typeof planHashes};
type Event = {kind: string; name?: string; ok?: boolean; details?: {end?: Visibility}} & Partial<CellRun>;

export function readStageSBaseline(directory: string, fixtureHash: string, head: string) {
  const read = (file: string) => readFileSync(join(directory, file), 'utf8');
  const status = JSON.parse(read('status.json')) as Status;
  const reportText = read('report.json');
  const report = JSON.parse(reportText) as IssueReport;
  assert.deepEqual([status.stage, status.status, status.head, status.fixtureHash],
    ['run', 'completed', head, fixtureHash], 'Use a completed #1394/#1395 run with the same checkout and fixture inputs');
  assert.deepEqual([report.label, report.issueValidity[1394], report.issueValidity[1395], report[1395].verdict],
    ['DIAGNOSTIC', 'VALID', 'VALID', 'DIAGNOSTIC'], 'Both baseline issues must be valid');
  const queryText = read('queries.json');
  assert.equal(digest(queryText), status.queryHash, 'Frozen census bytes differ from the baseline run');
  const census = JSON.parse(queryText) as FrozenCensus;
  assert.equal(census.fixtureHash, fixtureHash);
  assert.equal(census.sourcePin, sourcePin);
  assert.deepEqual(census.planHashes, planHashes);

  const rows = report[1395].tables;
  const expected = cells().filter(cell => cell.t1395 && !census.empty.includes(cell.query)).map(cellId);
  assert.ok(allPresent(expected, rows.map(row => row.cell)), 'Incomplete #1395 risk tables');
  const order = stageSOrder(rows);
  const reportedRows = new Map(rows.map(row => [row.cell, row]));
  const auditedIds = new Set([
    ...order[0].map(cellId), ...Object.keys(fingerprintV1),
    ...rows.filter(row => row.risk !== 'SAFE').map(row => row.cell),
  ]);
  const baseline = new Map<string, CellRun[]>();
  const eventsText = read('events.ndjson');
  let fixtureVisibility: Visibility | undefined;
  for (const line of eventsText.trimEnd().split('\n')) {
    const event = JSON.parse(line) as Event;
    if (event.kind === 'validity' && event.name === 'Visibility map and vacuum counts are stable' && event.ok) {
      fixtureVisibility = event.details?.end;
    }
    if (event.kind !== 'block' || event.phase !== 'W1' || !event.cell) continue;
    const id = cellId(event.cell);
    const runs = baseline.get(id) ?? [];
    runs.push(event as CellRun);
    baseline.set(id, runs);
  }
  assert.ok(fixtureVisibility, 'Missing final W1 visibility snapshot from baseline');

  for (const cell of cells().filter(cell => auditedIds.has(cellId(cell)))) {
    const id = cellId(cell);
    const runs = baseline.get(id) ?? [];
    const analyzed: ('A' | 'T')[] = [...(cell.a ? ['A' as const] : []), ...(cell.t1395 ? ['T' as const] : [])];
    const keys = Array.from({length: cycles}, (_, i) =>
      ['P', ...analyzed].map(block => `W1/${i + 1}/${id}/${block}`)).flat();
    assert.ok(allPresent(keys, runs.map(keyOf)), 'Missing or duplicate W1 baseline block for ' + id);
    assert.ok(runs.filter(run => run.block === 'P').every(run => run.data.production.length === 4),
      'Missing W1 production samples for ' + id);
    const reported = reportedRows.get(id);
    for (const block of analyzed) {
      // The report fingerprints Vf via Block T.
      if (block === 'A' && cell.variant === 'Vf') continue;
      const observed = runs.filter(run => run.block === block).map(({data: {cold}}) =>
        cold && {outcome: cold.outcome, counters: cold.facts?.counters});
      assert.ok(fixtureFingerprint(id, block, observed, reported?.counters),
        'W1 18k fingerprint mismatch for ' + id + '/' + block);
    }
    const summary = summarize(runs);
    const historical = fingerprintV1[id as keyof typeof fingerprintV1];
    if (historical) {
      assert.ok(summary.prod.every(({data}) => data.warmOff.length === 3 &&
        [...data.warmOff, data.warmOn].every(sample => sample?.outcome === 'completed' &&
          equalCounters(historical, sample.facts?.counters))), 'W1 18k fingerprint mismatch for ' + id + '/P');
    }
    if (reported) assert.equal(risk(summary.cold, summary.warm, !!summary.timeouts.length), reported.risk,
      'W1 production samples differ from #1395 risk class for ' + id);
  }
  return {census, order, baseline, fixtureVisibility, inputs: {
    head, fixtureHash, queryHash: status.queryHash, reportHash: digest(reportText), eventsHash: digest(eventsText),
  }};
}
