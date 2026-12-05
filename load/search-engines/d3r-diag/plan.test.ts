import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

test('Stage S accepts decision tails as a pair of positive integers', () => {
  const args = [fileURLToPath(new URL('./run.ts', import.meta.url)), '--stage-s', '--dry-run'];
  const valid = spawnSync(process.execPath, [...args, '--decision-tails=1500,116001'], {encoding: 'utf8'});
  assert.equal(valid.status, 0, valid.stderr);
  for (const value of ['', '1500', '0,1500', '-1,1500', '1.5,1500', '1500,9007199254740993']) {
    const invalid = spawnSync(process.execPath, [...args, `--decision-tails=${value}`], {encoding: 'utf8'});
    assert.equal(invalid.status, 1, value);
    assert.match(invalid.stderr, /with two positive integers/);
  }
});
