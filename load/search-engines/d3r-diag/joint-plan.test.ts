import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { searchTimeout } from '../d3r/path.ts';
import { jointPages } from './joint-pages.ts';
import { jointCells, jointId, jointOrder, jointPlan, matches, misses, pairs } from './joint-plan.ts';
import { order } from './plan.ts';

test('joint matrix has 25 pairs, seven anchor cells and a repeatable 1394 order', () => {
  assert.deepEqual(pairs.filter(c => c.scope === 224).map(c => c.query), [
    'T1', 'T2a', 'T2b', 'T3', 'T4a', 'T4b', 'T4c', 'L1', 'M-L8', 'M-L16', 'M-L60', 'M-L120', 'M-L254', 'N-L8', 'N-L29', 'N-L120',
  ]);
  assert.deepEqual(pairs.filter(c => c.scope === 20).map(c => c.query), ['T1', 'L1', 'M-L120', 'N-L29']);
  assert.deepEqual(pairs.filter(c => c.scope === 1).map(c => c.query), ['T1', 'L1', 'M-L120', 'N-L29', 'T4a']);
  assert.equal(matches.length, 10);
  assert.equal(misses.length, 5);
  assert.equal(new Set(jointCells.map(jointId)).size, 107);
  assert.equal(jointCells.filter(c => c.p1394).length, 21);
  assert.deepEqual(jointCells.filter(c => c.variant === 'V0').map(c => c.query), ['T1', 'T4a', 'L1']);
  assert.deepEqual(jointCells.filter(c => c.variant === 'Vf').map(c => c.query), ['T1', 'T2a', 'T2b', 'T3']);
  assert.deepEqual(jointOrder, order(jointCells, 3, 1394));
  assert.equal(jointPlan().coldRestarts, 642);
  assert.deepEqual(jointPlan().perCycle, {P: {cold: 1, warm: 3, quartetWarmOff: 3, guardMs: 2000},
    T: {coldOn: 1, warmOn: 1, warmOff: 3, guardMs: 60000}});
  assert.equal(searchTimeout, "SET LOCAL statement_timeout = '2s';");
});

test('joint V0 and V1 retain the SHA-256 of the SQL run with r6', () => {
  const pages = jointPages();
  const {V0, V1} = jointPlan(pages).sqlHashes;
  assert.equal(V0, '067b779b115400e6236d1e6e0b88f467cf3186a16360b52ec4ce6fe4d28c5ee9');
  assert.equal(V1, '11896bff97ad2cf97d7a137c949a22f83661ca097c848a151f369a7801a077dc');
  for (const arm of ['V0', 'V1'] as const) {
    assert.throws(() => jointPlan({...pages, [arm]: pages[arm] + '\n'}), new RegExp(`${arm} SQL differs from r6`));
  }
});

test('joint run refuses an existing results location before touching the host or fixture', () => {
  const path = mkdtempSync(`${tmpdir()}/d3r-joint-refusal-`);
  try {
    const {status, stderr} = spawnSync(process.execPath, [fileURLToPath(new URL('./joint.ts', import.meta.url)),
      '--run', '--go', 'test approval', '--out', path], {encoding: 'utf8'});
    assert.equal(status, 1);
    assert.match(stderr, /EEXIST/);
  } finally {
    rmdirSync(path);
  }
});
