import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { test } from 'node:test';
import { arms, revisions } from './config.ts';
import { applyPatch, checkPatches, imageSpec, patchFor, withArchive, withPinnedStacks } from './images.ts';

test('each arm selects its own patch and revision-plus-patch image identity', () => {
  const specs = arms.map(arm => {
    assert.equal(basename(patchFor(arm)), `patch-${arm}.diff`);
    const spec = imageSpec(arm);
    assert.equal(spec.tag, `fukulow-515-send:${spec.revision.slice(0, 12)}-${spec.patchHash.slice(0, 12)}`);
    assert.equal(spec.labels['io.fukulow.515-send.patch-sha256'], spec.patchHash);
    assert.equal(spec.labels['io.fukulow.515-send.classification'], 'DIAGNOSTIC');
    return spec;
  });
  assert.equal(new Set(specs.map(spec => spec.tag)).size, 3);
  assert.equal(imageSpec('B').revision, 'b975ffa0de92a256ffeb82f63af798e4c41f00f4');
  assert.equal(imageSpec('A').revision, '110a52425a61301a1ddcd4ec10f5679c2b001b3d');
  const a1266 = imageSpec('A1266');
  assert.equal(a1266.revision, imageSpec('A').revision);
  assert.deepEqual(a1266.productChange, {
    commit: '3b8101094eb5c7f5b83c0d84ecef717b6cdc723f', scope: 'server product changes only',
  });
});

test('git apply --check accepts the patch against each pinned source archive', () => checkPatches());

test('a different revision fails patch setup without modifying its archive', async () => {
  await withArchive(revisions.B, ['server/src/messages.rs', 'server/src/messages'], source => {
    assert.throws(() => applyPatch(source, 'A', true), /git apply --check/);
    assert.throws(() => applyPatch(source, 'A1266', true), /git apply --check/);
    applyPatch(source, 'B', true);
  });
});

test('A1266 uses the same archived stack files as A', async () => {
  await withPinnedStacks(({ A, A1266, B }) => {
    assert.equal(A1266, A);
    assert.notEqual(B, A);
  });
});
