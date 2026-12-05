import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { parseFixtureArgs } from './options.ts';

test('W1 fixture CLI defaults to full size and accepts a small dry run', () => {
  assert.deepEqual(parseFixtureArgs(['--out', 'fixture']),
    { out: resolve('fixture'), scale: 'full', dryRun: false });
  assert.deepEqual(parseFixtureArgs(['--out=/tmp/fixture with spaces', '--scale', 'small', '--dry-run']),
    { out: '/tmp/fixture with spaces', scale: 'small', dryRun: true });
});

test('W1 fixture CLI requires OUT and rejects unsupported arguments', () => {
  assert.throws(() => parseFixtureArgs([]), /--out DIR is required/);
  assert.throws(() => parseFixtureArgs(['--out', '']), /--out DIR is required/);
  assert.throws(() => parseFixtureArgs(['--out', 'fixture', '--scale', 'tiny']), /--scale must be full or small/);
  assert.throws(() => parseFixtureArgs(['--out', 'fixture', '--docker']), /Unknown option/);
});
