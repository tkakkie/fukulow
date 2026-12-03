import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sliceTargets, planTargets } from './targets.ts';

test('target slices are disjoint and both interleaved mixes round to the W2 10:5 proportion', () => {
  for (const size of [50, 2000]) {
    const picked = Array.from({length: size * 4}, (_, i) => ({
      organization: 'org', message: String(i), interleave: ((i * 7) % (size * 4)).toString().padStart(4, '0'),
    }));
    const {E1, E2, D1, M1, M2} = sliceTargets(picked, size);
    assert.deepEqual(E1, E2);
    const disjoint = [E1, D1, M1, M2];
    assert.ok(disjoint.every(slice => slice.length === size));
    assert.equal(new Set(disjoint.flat().map(t => t.message)).size, 4 * size);
    assert.ok(E1.every(t => t.kind === 'Edit') && D1.every(t => t.kind === 'Delete'));
    for (const mix of [M1, M2]) {
      assert.equal(mix.filter(t => t.kind === 'Edit').length, size === 50 ? 33 : 1333);
      assert.ok(mix.some((t, index) => index > 0 && t.kind === 'Edit' && mix[index - 1].kind === 'Delete'));
      const draws = mix.map(t => picked[Number(t.message)].interleave);
      assert.deepEqual(draws, [...draws].sort());
    }
  }
});

test('planning uses the W2 target draw over live Messages', async () => {
  await assert.rejects(planTargets(async text => {
    assert.match(text, /FROM public.messages WHERE NOT deleted/);
    assert.match(text, /md5\(concat_ws\('\/', 153202611, 'target', organization_id, id\)\) COLLATE "C", organization_id, id/);
    assert.match(text, /md5\(concat_ws\('\/', 153202611, 'interleave', organization_id, id\)\)/);
    return '';
  }, 50), /Insufficient diagnostic targets/);
});
