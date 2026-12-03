import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { options } from './options.ts';

const out = resolve(tmpdir(), 'diagnostic-wal-options-test');
const appImage = 'sha256:' + 'a'.repeat(64);
const args = [`--out=${out}`, `--app-image=${appImage}`];

test('full size requires a preserved backfill and smoke uses a fresh small fixture', () => {
  assert.throws(() => options(args), /--from-backfill is required/);
  assert.throws(() => options([...args, '--smoke', '--from-backfill=/somewhere']), /uses a fresh fixture/);
  assert.deepEqual(options([...args, '--smoke']), {out, appImage, smoke: true, from: undefined, rows: 1000, operations: 50});
  assert.deepEqual(options([...args, '--from-backfill=/somewhere']),
    {out, appImage, smoke: false, from: '/somewhere', rows: 1_000_000, operations: 2000});
});

test('output must be outside the checkout and full size requires an immutable image', () => {
  assert.throws(() => options([`--out=${resolve('inside')}`, `--app-image=${appImage}`, '--smoke']), /outside the checkout/);
  assert.throws(() => options([`--out=${out}`, '--app-image=latest', '--from-backfill=/somewhere']), /immutable app image ID/);
});
