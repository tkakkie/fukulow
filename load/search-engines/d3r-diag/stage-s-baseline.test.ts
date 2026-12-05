import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cellId, cells, margin, planHashes } from './plan.ts';
import { digest, readStageSBaseline } from './stage-s-baseline.ts';
import { anchorIds } from './stage-s-plan.ts';
import { fingerprintV1 } from './validity.ts';
import { sourcePin } from './variants.ts';

test('baseline artifacts select and verify the W1 anchor and unsafe cells without PostgreSQL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-s-baseline-'));
  try {
    const unsafe = 'M-L120-224-Vf';
    const empty = margin.filter(id => id !== 'T1' && id !== 'L1' && id !== 'M-L120');
    const save = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
    const fixtureHash = 'fixture hash';
    const head = 'head';
    const queries = {fixtureHash, sourcePin, planHashes, empty};
    save('queries.json', queries);
    save('status.json', {stage: 'run', status: 'completed', fixtureHash, head, queryHash: digest(JSON.stringify(queries))});
    const counters = fingerprintV1['T1-224-V1'];
    const tables = cells().filter(cell => cell.t1395 && !empty.some(id => id === cell.query)).map(cell => {
      const id = cellId(cell);
      return {cell: id, risk: id === unsafe ? 'OUT' : 'SAFE', counters: fingerprintV1[id as keyof typeof fingerprintV1] ?? counters};
    });
    save('report.json', {label: 'DIAGNOSTIC', issueValidity: {1394: 'VALID', 1395: 'VALID'},
      1395: {verdict: 'DIAGNOSTIC', tables}});
    const end = {pages: 100, allVisible: 90, vacuum: 0, autovacuum: 0, statsReset: null};
    const events: unknown[] = [{kind: 'validity', name: 'Visibility map and vacuum counts are stable', ok: true, details: {end}}];
    for (const cell of cells().filter(cell => anchorIds.includes(cellId(cell)) || cellId(cell) === unsafe)) {
      const id = cellId(cell);
      const completed = {outcome: 'completed', ms: 40};
      for (const cycle of [1, 2, 3]) {
        const common = {kind: 'block', phase: 'W1', cell, cycle};
        const cold = id === unsafe ? {outcome: 'search_timeout', ms: 2000} : completed;
        events.push({...common, block: 'P', data: {production: [cold, completed, completed, completed], warmOff: []}});
        const facts = {counters: fingerprintV1[id as keyof typeof fingerprintV1] ?? counters};
        const analyzed = {cold: {facts}};
        if (cell.a) events.push({...common, block: 'A', data: analyzed});
        if (cell.t1395) events.push({...common, block: 'T', data: analyzed});
      }
    }
    const writeEvents = () => writeFileSync(join(dir, 'events.ndjson'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
    writeEvents();
    const baseline = readStageSBaseline(dir, fixtureHash, head);
    assert.equal(baseline.order.length, 3);
    assert.ok(baseline.order.every(order => order.some(cell => cellId(cell) === unsafe)));
    assert.deepEqual(baseline.fixtureVisibility, end);

    const last = events.at(-1) as {data: {cold: {facts: {counters: typeof counters}}}};
    last.data = {cold: {facts: {counters: {...counters, visits: counters.visits + 1}}}};
    writeEvents();
    assert.throws(() => readStageSBaseline(dir, fixtureHash, head), /W1 18k fingerprint mismatch/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
