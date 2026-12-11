import assert from 'node:assert/strict';
import { test } from 'node:test';
import { options, order, workload } from './options.ts';

const base = 'a'.repeat(40), candidate = 'b'.repeat(40), harness = 'c'.repeat(40);
const args = ['--base-sha', base, '--candidate-sha', candidate, '--runs-dir', '/tmp/probe-1579', '--fill-descriptions'];

test('CLI accepts smoke and distinguishes Ubuntu and pinned harness arguments', () => {
  assert.deepEqual(options(['--smoke', ...args]), {
    mode: 'smoke', base, candidate, runsDir: '/tmp/probe-1579', harness: undefined, helper: undefined,
  });
  for (const mode of ['rehearsal', 'formal']) {
    const command = ['--' + mode, ...args, '--harness-sha', harness];
    assert.throws(() => options(command), /perf-helper/);
    assert.equal(options(command, true).harness, harness);
    assert.equal(options([...command, '--perf-helper', '/opt/probe/helper']).mode, mode);
    assert.throws(() => options(['--' + mode, ...args]), /pinned/);
  }
});

test('CLI rejects missing, ambiguous and malformed arguments', () => {
  assert.throws(() => options(args), /exactly one/);
  assert.throws(() => options(['--smoke', '--formal', ...args]), /exactly one/);
  assert.throws(() => options(['--smoke', ...args.slice(0, -1)]), /fill-descriptions/);
  assert.throws(() => options(['--smoke', ...args.with(1, 'origin/main')]), /full arm SHAs/);
  assert.throws(() => options(['--smoke', ...args.with(1, candidate)]), /distinct/);
  assert.throws(() => options(['--smoke', ...args, '--surprise']), /Unknown option/);
});

test('formal runs B/A, A/B, B/A and rehearsal preserves the formal workload', () => {
  const first = ['base', 'candidate'];
  assert.deepEqual(order('formal'), [first, ['candidate', 'base'], first]);
  assert.deepEqual(order('rehearsal'), [first]);
  assert.deepEqual(order('smoke'), [first]);
  assert.deepEqual(workload('rehearsal'), workload('formal'));
  assert.deepEqual(workload('formal'), {
    seconds: 30, sqlPairs: 20, httpWarmups: 20, httpSerial: 200, channels: 200, unreadTopics: 108, members: 4000,
  });
});
