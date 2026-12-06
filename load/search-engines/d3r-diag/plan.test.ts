import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cellId, cells, checkPlan, coldSelection, margin, order, typical } from './plan.ts';

test('the amended matrix has 53 and 20 cells with exactly four P cells shared', () => {
  const design = checkPlan();
  assert.equal(design.label, 'DIAGNOSTIC');
  assert.equal(design.cells.length, 69);
  assert.deepEqual(design.cells.filter(c => c.p1394 && c.t1395).map(cellId).sort(),
    ['L1-224-V1', 'L1-224-Vf', 'T1-224-V1', 'T1-224-Vf']);
  assert.deepEqual(design.coldRestartsPerCycle, {P: 69, A: 6, T: 20, selection: 2});
  assert.deepEqual(design.aliases, {'M-L2': 'T1', 'M-L29': 'L1'});
  assert.deepEqual(design.cells.filter(c => c.query === 'N-L29').map(cellId).sort(),
    ['N-L29-1-V1', 'N-L29-20-V1', 'N-L29-224-V1']);
});

test('the schedule removes retired cells from each original permutation', () => {
  const retired = ['T5', 'R-L16', 'R-L120'];
  assert.ok([...typical, ...margin].every(query => !retired.includes(query)));
  const plan = checkPlan();
  assert.ok(plan.cells.every(cell => !retired.includes(cell.query)));
  const ids = plan.cells.map(cellId);
  const original = [...ids.slice(0, 27), ...['V1', 'Vf', 'V3a', 'V3b', 'V4'].map(variant => `T5-224-${variant}`),
    ...ids.slice(27), 'R-L16-224-V1', 'R-L120-224-V1', ...coldSelection];
  assert.deepEqual(plan.permutations.map(cycle => cycle.map(e => e.kind === 'cell' ? cellId(e.cell) : e.query)),
    order(original).map(cycle => cycle.filter(id => !retired.some(query => id.startsWith(query + '-')))));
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
