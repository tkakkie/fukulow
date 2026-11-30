import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { test } from 'node:test';
import { revisions } from './config.ts';
import { applyPatch, checkPatches, patchFor, withArchive } from './images.ts';

test('only the two complete revision pins select a probe patch', () => {
  assert.equal(basename(patchFor('110a52425a61301a1ddcd4ec10f5679c2b001b3d')), 'patch-A.diff');
  assert.equal(basename(patchFor('b975ffa0de92a256ffeb82f63af798e4c41f00f4')), 'patch-B.diff');
  assert.throws(() => patchFor('110a5242'), /Unknown/);
  assert.throws(() => patchFor('de3588586740ccd1ee5af3a4a89d9a0cbad8d2b5'), /Unknown/);
});

test('git apply --check accepts the patch against each pinned source archive', checkPatches);

test('a different revision fails patch setup without modifying its archive', async () => {
  await withArchive(revisions.B, ['server/src/messages.rs', 'server/src/messages'], source => {
    assert.throws(() => applyPatch(source, revisions.A, true), /git apply --check/);
    applyPatch(source, revisions.B, true);
  });
});
