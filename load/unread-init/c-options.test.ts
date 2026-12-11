import assert from 'node:assert/strict';
import test from 'node:test';
import { cOptions } from './c-options.ts';

const revision = 'a'.repeat(40);
const run = ['--plan-only', '--revision', revision, '--out', '/tmp/plan-rehearsal'];

test('plan-only requires an explicit full SHA and output directory', () => {
  assert.equal(cOptions(run).planOnly, true);
  for (const argv of [['--plan-only'], ['--plan-only', '--revision', revision],
    ['--plan-only', '--out', '/tmp/plan-rehearsal'], ['--plan-only', '--revision', 'HEAD', '--out', '/tmp/plan-rehearsal']]) {
    assert.throws(() => cOptions(argv), /requires --revision SHA.*--out DIR/);
  }
});

test('plan-only cannot select points or combine with another run mode', () => {
  for (const extra of [['--full'], ['--rehearsal'], ['--tiny'], ['--extend', '/tmp/parent', '--points', 'a'], ['--points', 'a']]) {
    assert.throws(() => cOptions([...run, ...extra]), /choose --estimate/);
  }
  assert.throws(() => cOptions([...run, '--estimate']), /takes no run arguments/);
});

test('plan-only and its estimate use the complete full matrix in registered order', () => {
  const { points } = cOptions(run);
  assert.deepEqual(points, cOptions(['--full', ...run.slice(1)]).points);
  assert.deepEqual(points, cOptions(['--estimate', '--plan-only']).points);
  assert.equal(points.filter(point => point.stratum === 'original').length, 24);
  assert.deepEqual(points.slice(-4).map(point => [point.operation, point.topics, point.members, point.stratum]), [
    ['public', 10000, 1000, 'at-cutoff'], ['public', 10000, 1000, 'over-cutoff'],
    ['public', 10000, 1000, 'mixed'], ['public', 10000, 1000, 'near-all-marked'],
  ]);
});

test('registered rehearsal is a complete mode and excludes the standalone tiny diagnostic', () => {
  const invocation = ['--rehearsal', ...run.slice(1)];
  assert.equal(cOptions(invocation).rehearsal, true);
  assert.equal(cOptions(invocation).points.length, 16);
  assert.equal(cOptions(['--tiny', ...run.slice(1)]).rehearsal, false);
  assert.equal(cOptions(['--tiny', ...run.slice(1)]).points.length, 5);
  for (const extra of [['--tiny'], ['--plan-only'], ['--estimate'], ['--full'], ['--points='], ['--points', 'a'],
    ['--extend', 'parent', '--points', 'a'], ['--cost', 'public-10000x1000-at-cutoff']]) {
    assert.throws(() => cOptions([...invocation, ...extra]), /choose --estimate/);
  }
  assert.throws(() => cOptions([...invocation, '--rehearsal-evidence', 'parent']), /requires --full/);
});

const cost = ['--cost', 'public-10000x1000-at-cutoff', ...run.slice(1)];

test('cost selects exactly one full-matrix point and retains its schedule index', () => {
  const options = cOptions(cost);
  assert.deepEqual(options.cost, { point: cOptions(run).points[24], index: 24, capSeconds: 14400 });
  assert.deepEqual(options.points, [options.cost?.point]);
  assert.equal(cOptions([...cost, '--cap-seconds', '60']).cost?.capSeconds, 60);
});

test('cost rejects unknown points, incompatible modes and invalid run arguments', () => {
  for (const name of ['', 'public-10x100-at-cutoff', 'public-10000x1000', 'public-10000x1000-at-cutoff,other']) {
    assert.throws(() => cOptions(['--cost', name, ...run.slice(1)]), /unknown --cost point/);
  }
  for (const extra of [['--full'], ['--plan-only'], ['--estimate'], ['--rehearsal'], ['--tiny'],
    ['--extend', 'parent', '--points', 'a'], ['--points', 'a']]) {
    assert.throws(() => cOptions([...cost, ...extra]), /choose --estimate/);
  }
  assert.throws(() => cOptions([...cost, '--cost', cost[1]]), /exactly one POINT/);
  assert.throws(() => cOptions(cost.slice(0, 2)), /requires --revision SHA.*--out DIR/);
  assert.throws(() => cOptions([...cost, '--revision', 'HEAD']), /requires --revision SHA/);
  assert.throws(() => cOptions([...cost, '--out', ' ']), /requires --revision SHA/);
  for (const cap of ['', '0', '-1', '0.5', 'Infinity', '2147484']) {
    assert.throws(() => cOptions([...cost, `--cap-seconds=${cap}`]), /positive integer/);
  }
  assert.throws(() => cOptions([...run, '--cap-seconds', '60']), /requires --cost/);
});
