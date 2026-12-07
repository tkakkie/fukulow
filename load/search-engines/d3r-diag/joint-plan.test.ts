import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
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
