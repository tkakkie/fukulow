import assert from 'node:assert/strict';
import { runBlock, standalone, type Sample } from './blocks.ts';
import { queryAt, type Census } from './census.ts';
import { censusSql } from './census-sql.ts';
import { chosen } from './exactness.ts';
import { type Fixture } from './fixture.ts';
import { cacheController, hostCheck } from './host.ts';
import type { Output } from './output.ts';
import { cellId, type Cell, type QueryId } from './plan.ts';
import { withPsql } from './psql.ts';
import type { CellRun } from './records.ts';
import { censusMatches, clean, equalCounters, fingerprints, positiveIo, provenCold } from './validity.ts';
import type { V4Availability } from './v4.ts';
import { type Pages } from './variants.ts';

export type Check = {name: string; ok: boolean; details?: unknown; issue?: 1394 | 1395};
export function measurement(fixture: Fixture, pages: Pages, census: Census, session: string, output: Output,
  v4: V4Availability) {
  const checks: Check[] = [];
  const records: CellRun[] = [];
  const isolated: Record<string, Sample[]> = {};
  const cache = cacheController(fixture, session);
  const expected = fingerprints(fixture.previous);

  function check(name: string, ok: boolean, details?: unknown, stop = true, issue?: Check['issue']) {
    const entry = {name, ok, details, issue};
    checks.push(entry);
    output.event({kind: 'validity', ...entry});
    if (stop) assert.ok(ok, name);
  }

  function host(label: string, stop = true) {
    const result = hostCheck(fixture, session);
    check(`Clean host under HOST-BUSY (${label})`, clean(result), result, stop);
  }

  async function measure(cell: Cell, block: 'P' | 'T' | 'A', cycle: number, phase: CellRun['phase'], target = fixture) {
    if (cell.variant === 'V4' && !v4.eligible) return;
    const datum = queryAt(census, cell.query, cell.scope);
    const id = cellId(cell);
    const name = `${phase}/${cycle}/${id}/${block}`;
    let proof: Parameters<typeof provenCold>[0] = {restarted: false, dropped: false};
    await cache.cold(block !== 'P', event => {
      proof = event;
      check(`Cold restart and cache drop ${name}`, event.restarted && event.dropped, event, false);
    });
    const run = () => runBlock(target, pages, cell, datum, block, phase === 'W1', postmaster =>
      check(`Cold backend ${name}`, provenCold(proof, postmaster), {proof, backend: postmaster}));
    const measured = cell.variant === 'V4' ? await v4.attempt(name, run) : await run();
    if (!measured) return;
    const {result, dockerExecWallMs} = measured;
    const record = {cell, datum, cycle, phase, block, data: result, wallMs: dockerExecWallMs};
    records.push(record);
    output.event({kind: 'block', ...record});
    check(`Prepared generic executions ${name}`, result.prepared.custom === 0 && result.prepared.generic > 0, result.prepared);
    const explain = [...result.warmOff, result.warmOn, result.cold].flatMap(sample => sample?.facts ? [sample.facts] : []);
    for (const facts of explain) check(`Generic page plan ${name}`, facts.generic);
    if (phase === 'W1' && block === 'P' && expected[id]) {
      check(`Historical fingerprint ${name}`, explain.length > 0 &&
        explain.every(facts => equalCounters(expected[id], facts.counters)),
      {expected: expected[id], actual: explain.map(f => f.counters)});
    }
    if (result.cold) check(`Cold read time ${name}`, positiveIo(result.cold), result.cold.facts?.ioReadMs);
    return record;
  }

  async function coldSelection(query: QueryId, cycle: number) {
    const name = `S-sel/${cycle}/${query}`;
    let proof: Parameters<typeof provenCold>[0] = {restarted: false, dropped: false};
    await cache.cold(true, event => {
      proof = event;
      check(`Cold restart and cache drop ${name}`, event.restarted && event.dropped, event, false);
    });
    const {result, dockerExecWallMs} = await standalone(fixture, pages, queryAt(census, query, 224));
    (isolated[query] ??= []).push(result.sample);
    output.event({kind: 'standalone', query, cycle, ...result, dockerExecWallMs});
    check(`Cold backend ${name}`, provenCold(proof, result.postmaster), {proof, backend: result.postmaster});
    check(`Cold read time ${name}`, positiveIo(result.sample), result.sample.facts?.ioReadMs);
    check(`Prepared generic executions ${name}`, result.prepared.custom === 0 && result.prepared.generic === 1, result.prepared);
    return result.sample;
  }

  async function verifyCensus(cells: Cell[], cycle: number) {
    await withPsql(fixture, async run => {
      const db = censusSql(run, fixture);
      for (const cell of cells) {
        if (cell.variant === 'V4' && !v4.eligible) continue;
        const datum = queryAt(census, cell.query, cell.scope);
        const id = `${cycle}/${cellId(cell)}`;
        const choose = () => chosen(run, fixture, pages, cell.scope, datum.tokens, datum.ranked, cell.variant,
          undefined, datum.chosen[16384]);
        const selected = cell.variant === 'V4' ? await v4.attempt(`census check ${id}`, choose) : await choose();
        if (selected === undefined) continue;
        if (cell.t1395) {
          const counts = await db.counts(datum.ranked, cell.scope);
          const actual = {chosen: selected, saturated: Object.values(counts).filter(n => n >= 16384).length};
          check(`Census counters ${id}`, censusMatches(datum, actual), {expected: datum, actual}, false, 1395);
        } else {
          const cap = cell.variant === 'V3a' ? 4096 : cell.variant === 'V3b' ? 1024 : 16384;
          const expected = cell.variant === 'V0' ? datum.ranked[0] : datum.chosen[cap];
          check(`Census driver ${id}`, selected === expected, {expected, selected});
        }
      }
    });
  }
  return {check, checks, host, measure, coldSelection, records, isolated, verifyCensus, restore: cache.restore};
}
export type Measurement = ReturnType<typeof measurement>;
