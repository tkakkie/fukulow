import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cellId, cells, checkPlan, order } from './plan.ts';

test('the draft matrix has 58 and 22 cells with exactly four P cells shared', () => {
  const design = checkPlan();
  assert.equal(design.label, 'DIAGNOSTIC');
  assert.equal(design.cells.length, 76);
  assert.deepEqual(design.cells.filter(c => c.p1394 && c.t1395).map(cellId).sort(),
    ['L1-224-V1', 'L1-224-Vf', 'T1-224-V1', 'T1-224-Vf']);
  assert.deepEqual(design.coldRestartsPerCycle, {P: 76, A: 6, T: 22, selection: 2});
});

test('seeded permutation is reproducible, varies by cycle and covers every cell', () => {
  const original = cells().map(cellId);
  const cycles = order(original);
  assert.deepEqual(cycles, order(original));
  assert.notDeepEqual(cycles, order(original, 3, 1395));
  assert.notDeepEqual(cycles[0], cycles[1]);
  assert.notDeepEqual(cycles[1], cycles[2]);
  for (const cycle of cycles) assert.deepEqual([...cycle].sort(), [...original].sort());
});

test('both CLI aliases work without a database and print the whole schedule', () => {
  for (const flag of ['--check-plan', '--dry-run']) {
    const stdout = execFileSync(process.execPath, [fileURLToPath(new URL('./run.ts', import.meta.url)), flag], {encoding: 'utf8'});
    const output = JSON.parse(stdout);
    assert.equal(output.seed, 1394);
    assert.equal(output.permutations.length, 3);
    assert.match(output.duration, /6–7 h/);
  }
});
