import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cellId, cells, margin, planHashes } from './plan.ts';
import { digest, readStageSBaseline } from './stage-s-baseline.ts';
import { fingerprintV1 } from './validity.ts';
import { sourcePin } from './variants.ts';

test('baseline artifacts verify historical anchors and guarded cells while scheduling only V1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-s-baseline-'));
  try {
    const unsafe = 'M-L120-224-Vf';
    const mapped = 'M-L120-224-V1';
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
      return {cell: id, risk: id === unsafe ? 'OUT' : 'SAFE',
        counters: id === unsafe ? null : fingerprintV1[id as keyof typeof fingerprintV1] ?? counters};
    });
    save('report.json', {label: 'DIAGNOSTIC', issueValidity: {1394: 'VALID', 1395: 'VALID'},
      1395: {verdict: 'DIAGNOSTIC', tables}});
    const end = {pages: 100, allVisible: 90, vacuum: 0, autovacuum: 0, statsReset: null};
    const events: unknown[] = [{kind: 'validity', name: 'Visibility map and vacuum counts are stable', ok: true, details: {end}}];
    const guarded = {cold: {outcome: '> 60 s'}};
    let changedT = {data: guarded as unknown};
    let changedAnchor = {data: {} as unknown};
    for (const cell of cells().filter(cell => cellId(cell) in fingerprintV1 || [unsafe, mapped].includes(cellId(cell)))) {
      const id = cellId(cell);
      const completed = {outcome: 'completed', ms: 40};
      for (const cycle of [1, 2, 3]) {
        const common = {kind: 'block', phase: 'W1', cell, cycle};
        const cold = id === unsafe ? {outcome: 'search_timeout', ms: 2000} : completed;
        const facts = {counters: fingerprintV1[id as keyof typeof fingerprintV1] ?? counters};
        const warm = {...completed, facts};
        const production = {...common, block: 'P', data: {production: [cold, completed, completed, completed],
          warmOff: cell.p1394 ? [warm, warm, warm] : [], warmOn: cell.p1394 ? warm : undefined}};
        events.push(production);
        if (id === 'T4a-1-V1') changedAnchor = production;
        const analyzed = {cold: {...completed, facts}};
        if (cell.a) events.push({...common, block: 'A', data: analyzed});
        if (cell.t1395) {
          const event = {...common, block: 'T', data: id === unsafe || id === mapped && cycle === 1 ? guarded : analyzed};
          events.push(event);
          if (id === mapped && cycle === 3) changedT = event;
        }
      }
    }
    const writeEvents = () => writeFileSync(join(dir, 'events.ndjson'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
    writeEvents();
    const baseline = readStageSBaseline(dir, fixtureHash, head);
    assert.equal(baseline.order.length, 3);
    assert.ok(baseline.order.every(order => order.every(cell => cell.variant === 'V1') &&
      order.some(cell => cellId(cell) === mapped)));
    assert.deepEqual(baseline.fixtureVisibility, end);

    const original = changedT.data;
    changedT.data = {cold: {outcome: 'completed', facts: {counters: {...counters, visits: counters.visits + 1}}}};
    writeEvents();
    assert.throws(() => readStageSBaseline(dir, fixtureHash, head), /W1 18k fingerprint mismatch for M-L120-224-V1\/T/);
    changedT.data = original;

    const anchorData = changedAnchor.data as {warmOn: unknown};
    anchorData.warmOn = undefined;
    writeEvents();
    assert.throws(() => readStageSBaseline(dir, fixtureHash, head), /W1 18k fingerprint mismatch for T4a-1-V1\/P/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
