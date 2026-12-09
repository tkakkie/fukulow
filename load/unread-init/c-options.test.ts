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
