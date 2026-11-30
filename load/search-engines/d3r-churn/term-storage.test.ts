import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tailSql, visibilityCoverage } from './term-storage.ts';

test('visibility coverage uses heap blocks, with no share for the empty W0 tail', () => {
  assert.deepEqual(visibilityCoverage({all_visible: 4, all_frozen: 2, heap_pages: 8}), {
    all_visible: 4, all_frozen: 2, heap_pages: 8, allVisibleShare: 0.5, allFrozenShare: 0.25,
  });
  assert.deepEqual(visibilityCoverage({all_visible: 0, all_frozen: 0, heap_pages: 0}), {
    all_visible: 0, all_frozen: 0, heap_pages: 0, allVisibleShare: null, allFrozenShare: null,
  });
  assert.throws(() => visibilityCoverage({all_visible: 4, all_frozen: 5, heap_pages: 8}), /Invalid visibility/);
  assert.throws(() => visibilityCoverage({all_visible: 9, all_frozen: 5, heap_pages: 8}), /Invalid visibility/);
});

test('W1 tail coverage includes the W0 end block through the current last block', () => {
  const sql = tailSql(120, 180);
  assert.match(sql, /pg_visibility_map\('public.message_search_terms'\) WHERE blkno >= 120 AND blkno < 180/);
  assert.match(sql, /'heap_pages', 60/);
  assert.throws(() => tailSql(180, 120), /Invalid visibility block range/);
});
