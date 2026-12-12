import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPlan, clients, options, order, workload } from './options.ts';

test('the dry-run exposes the fixed workload, lane levels and pair orders', () => {
  assert.deepEqual(workload(), { seconds: 30, sqlPairs: 20, httpWarmups: 20, httpSerial: 200,
    channels: 200, unreadTopics: 108, members: 4000 });
  assert.deepEqual(clients, [1, 4, 8, 16]);
  assert.deepEqual(checkPlan().pairs, [['base', 'candidate'], ['candidate', 'base'], ['base', 'candidate']]);
  assert.deepEqual(checkPlan().rehearsal, [['base', 'candidate']]);
  assert.deepEqual(order('smoke'), [['base', 'candidate']]);
});

test('every run requires W1 fill and Ubuntu runs require the pinned harness and placement helper', () => {
  const common = ['--runs-dir', 'runs', '--fill-mutes'];
  assert.equal(options(['--smoke', ...common]).mode, 'smoke');
  assert.throws(() => options(['--smoke', '--runs-dir', 'runs']), /fill-mutes/);
  assert.throws(() => options(['--formal', ...common]), /pinned harness SHA/);
  const pinned = [...common, '--harness-sha', 'a'.repeat(40)];
  assert.throws(() => options(['--rehearsal', ...pinned]), /perf-helper/);
  assert.equal(options(['--formal', ...pinned, '--perf-helper', 'helper']).mode, 'formal');
  assert.throws(() => options(['--formal', '--rehearsal', ...pinned]), /exactly one/);
  assert.throws(() => options(['--smoke', ...common, '--seconds', '1']), /Unknown option/);
});
