import assert from 'node:assert/strict';
import test from 'node:test';
import { jointCells, jointId } from './joint-plan.ts';
import { all, any, judgeJoint, material, recovers, regression, risk, type Evidence, type Timed, type Timings } from './joint-verdict.ts';

const timed = (ms: number, censored = false): Timed => ({ms, censored});
const series = (ms: number, n: number) => Array.from({length: n}, () => timed(ms));
function cell(cold = 200, warm = 100, executeWarm = 50): Timings {
  const production = Array.from({length: 12}, (_, i) => timed(i % 4 === 0 ? cold : executeWarm));
  return {production, cold: production.filter((_, i) => i % 4 === 0), warm: series(warm, 9)};
}

test('D1 applies both inclusive materiality cutoffs and censored lower bounds', () => {
  for (const [mode, threshold] of [['warm', 5], ['cold', 50]] as const) {
    assert.equal(material(series(30 + threshold, 3), series(30, 3), mode), 'PASS');
    assert.equal(material(series(30 + threshold + .001, 3), series(30, 3), mode), 'PASS');
    assert.equal(material(series(30 + threshold - .01, 3), series(30, 3), mode), 'FAIL');
    assert.equal(material(series(1100, 3), series(1000, 3), mode), 'PASS');
    assert.equal(material(series(1099.99, 3), series(1000, 3), mode), 'FAIL');
    const vf = series(100, 3);
    assert.equal(material([timed(100 + threshold + 10), timed(100 + 2 * threshold, true), timed(100 + 2 * threshold)], vf, mode), 'PASS');
    assert.equal(material([timed(100), timed(100, true), timed(1000)], vf, mode), 'NOT DECIDABLE');
    vf[2].censored = true;
    assert.equal(material(series(1000, 3), vf, mode), 'NOT DECIDABLE');
  }
});

test('decimal timings pass exactly at each relative or recovery boundary', () => {
  assert.equal(material(series(55.022, 9), series(50.02, 9), 'warm'), 'PASS');
  assert.equal(material(series(55.021, 9), series(50.02, 9), 'warm'), 'FAIL');
  const base = cell(114.71, 114.71);
  const atLimit = cell(146.181, 128.181);
  const overLimit = cell(146.182, 128.182);
  assert.equal(regression(base, atLimit).status, 'PASS');
  assert.equal(regression(base, overLimit).cold, 'FAIL');
  assert.equal(regression(base, overLimit).warm, 'FAIL');
  assert.equal(recovers(series(100.101, 3), series(100.099, 3), series(100.1, 3)), 'PASS');
  assert.equal(recovers(series(100.101, 3), series(100.099, 3), series(100.101, 3)), 'FAIL');
});

test('D4 accepts exact half recovery, requires positive overhead and refuses any censored input', () => {
  const v1 = series(110, 3), vf = series(100, 3), arm = series(105, 3);
  assert.equal(recovers(v1, vf, arm), 'PASS');
  assert.equal(recovers(v1, vf, series(105.001, 3)), 'FAIL');
  assert.equal(recovers(vf, vf, series(50, 3)), 'FAIL');
  assert.equal(recovers(vf, v1, series(50, 3)), 'FAIL');
  assert.equal(recovers(series(101, 3), vf, series(100.5, 3)), 'PASS');
  for (const sample of [v1, vf, arm]) {
    sample[0].censored = true;
    assert.equal(recovers(v1, vf, arm), 'NOT DECIDABLE');
    sample[0].censored = false;
  }
});

test('D3 judges cold elapsed even when cancelled and matches timeout slots by cycle and position', () => {
  assert.equal(risk(cell(1599.99, 100, 999.99)), 'SAFE');
  assert.equal(risk(cell(1600)), 'AT RISK');
  assert.equal(risk(cell(100, 100, 1000)), 'AT RISK');
  assert.equal(risk(cell(1999.99)), 'AT RISK');
  assert.equal(risk(cell(2000)), 'OUT');
  const v1 = cell(100), arm = cell(130);
  assert.equal(regression(v1, arm).cold, 'PASS');
  arm.cold[2].ms = arm.cold[1].ms = 130.001;
  assert.equal(regression(v1, arm).cold, 'FAIL');
  assert.equal(regression(v1, cell(1600)).worseClass, true);
  v1.production[0].censored = arm.production[4].censored = true;
  arm.cold[1].ms = 2000;
  assert.equal(risk(arm), 'OUT');
  assert.equal(risk(v1), 'OUT');
  assert.deepEqual(regression(v1, arm).newTimeouts, [{cycle: 2, position: 0}]);
  assert.equal(regression(v1, arm).cold, 'FAIL');
  arm.production[4].censored = false;
  arm.production[0].censored = true;
  arm.production[10].censored = true;
  assert.deepEqual(regression(v1, arm).newTimeouts, [{cycle: 3, position: 2}]);
  arm.production[10].censored = false;
  assert.deepEqual(regression(v1, arm).newTimeouts, []);
  assert.equal(regression(v1, arm).cold, 'FAIL');
});

test('D3 warm handles complete, partially censored and incomplete plans independently of other failures', () => {
  const v1 = cell(), arm = cell(200, 112);
  assert.equal(regression(v1, arm).warm, 'PASS');
  arm.warm = series(112.001, 9);
  assert.equal(regression(v1, arm).warm, 'FAIL');
  v1.warm[8] = timed(2000, true);
  assert.equal(regression(v1, arm).warm, 'NOT DECIDABLE');
  arm.warm = series(112, 9);
  assert.equal(regression(v1, arm).warm, 'PASS');
  arm.warm[1] = timed(2000, true);
  assert.equal(regression(v1, arm).warm, 'NOT DECIDABLE');
  arm.production[1].censored = true;
  assert.equal(regression(v1, arm).status, 'FAIL');
  v1.warm[8] = timed(100);
  assert.equal(regression(v1, arm).warm, 'FAIL');
});

test('D3 uses the guard value when censored V1 plans determine the median lower bound', () => {
  const v1 = cell();
  v1.warm.splice(4, 5, ...Array.from({length: 5}, () => timed(2000, true)));
  assert.equal(regression(v1, cell(200, 2202)).warm, 'PASS');
  assert.equal(regression(v1, cell(200, 2202.001)).warm, 'NOT DECIDABLE');
});

function competition(): Evidence {
  const timings = Object.fromEntries(jointCells.map(c => [jointId(c), c.variant === 'Vf' ? cell(100, 90)
    : ['T2a', 'T2b'].includes(c.query) && c.variant !== 'V1' ? cell(100, 90) : cell()]));
  for (const id of Object.keys(timings)) if (id.startsWith('N-') && id.endsWith('-V1')) timings[id] = cell(2000);
  timings['L1-224-V1'] = timings['L1-224-V2'] = timings['L1-224-V2+absence'] = cell(1600);
  return {timings, eligibility: {V2: 'PASS', 'V2+absence': 'PASS', Full: 'PASS'},
    empty: {'V2+absence': true, Full: true},
    leak: {short: {V2: 'PASS', 'V2+absence': 'PASS', Full: 'PASS'}, long: {'V2+absence': 'PASS', Full: 'PASS'}}};
}

test('D4 alternatives require both modes on the same T2 query, and a V2 rejection blocks all arms', () => {
  assert.equal(any(['FAIL', 'NOT DECIDABLE', 'PASS']), 'PASS');
  assert.equal(any(['FAIL', 'NOT DECIDABLE']), 'NOT DECIDABLE');
  assert.equal(any(['FAIL', 'FAIL']), 'FAIL');
  assert.equal(all(['FAIL', 'NOT DECIDABLE']), 'FAIL');
  const data = competition();
  data.timings['T2a-224-V2'] = cell(100, 100);
  data.timings['T2b-224-V2'] = cell(200, 90);
  assert.equal(judgeJoint(data).standaloneD4, 'FAIL');
  assert.equal(judgeJoint(data).selected, 'V1');
  assert.ok(judgeJoint(data).arms.every(a => a.status === 'FAIL'));
  data.timings['T2b-224-V2'].cold[0].censored = true;
  assert.ok(judgeJoint(data).arms.every(a => a.status === 'NOT DECIDABLE'));
  data.timings['T2a-224-V2'] = cell(100, 90);
  assert.equal(judgeJoint(data).standaloneD4, 'PASS');
  data.eligibility.V2 = 'FAIL';
  assert.equal(judgeJoint(data).selected, 'V1');
});

test('D1 failure blocks all arms; a lower bound below the cutoff does not prove immateriality', () => {
  const data = competition();
  for (const query of ['T1', 'T2a', 'T2b', 'T3']) data.timings[`${query}-224-Vf`] = cell(199, 99);
  assert.equal(judgeJoint(data).d1, 'FAIL');
  assert.equal(judgeJoint(data).selected, 'V1');
  data.timings['T1-224-V1'].warm[0].censored = true;
  assert.equal(judgeJoint(data).d1, 'NOT DECIDABLE');
  assert.ok(judgeJoint(data).arms.every(a => a.status !== 'PASS'));
});

test('selection uses five exact SAFE misses, a Full-only SAFE match and both #689 gates', () => {
  const data = competition();
  assert.equal(judgeJoint(data).selected, 'Full');
  assert.equal(judgeJoint(data).gapClosed, true);
  assert.equal(judgeJoint(data).t1Overhead, 'OPEN');
  data.timings['T4c-224-Full'] = data.timings['T4c-224-V1'] = cell(2000);
  assert.equal(judgeJoint(data).gapClosed, true);
  data.timings['M-L120-1-Full'] = data.timings['M-L120-1-V1'] = cell(1600);
  assert.equal(judgeJoint(data).selected, 'Full');
  assert.equal(judgeJoint(data).gapClosed, false);
  data.timings['L1-224-V2+absence'] = cell();
  assert.equal(judgeJoint(data).selected, 'V2+absence');
  data.timings['L1-224-V2+absence'] = cell(1600);
  data.timings['N-L29-20-Full'] = cell(1600);
  assert.equal(judgeJoint(data).selected, 'V2+absence');
  data.timings['N-L29-20-Full'] = cell();
  data.empty.Full = false;
  assert.equal(judgeJoint(data).selected, 'V2+absence');
  data.empty.Full = true;
  delete data.leak.long!.Full;
  assert.equal(judgeJoint(data).arms[2].status, 'NOT DECIDABLE');
  assert.equal(judgeJoint(data).selected, 'V2+absence');
  data.leak.short!['V2+absence'] = 'FAIL';
  assert.equal(judgeJoint(data).selected, 'V2');
  delete data.leak.short!.V2;
  assert.equal(judgeJoint(data).selected, 'V1');
});

test('T1 has no D4 gate but can still reject every candidate through D3', () => {
  const data = competition();
  assert.equal(judgeJoint(data).selected, 'Full');
  for (const arm of ['V2', 'V2+absence', 'Full']) data.timings[`T1-224-${arm}`].warm = series(113, 9);
  assert.equal(judgeJoint(data).standaloneD4, 'PASS');
  assert.ok(judgeJoint(data).arms.every(a => a.d3 === 'FAIL'));
  assert.equal(judgeJoint(data).selected, 'V1');
});
