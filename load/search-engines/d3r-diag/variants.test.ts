import assert from 'node:assert/strict';
import test from 'node:test';
import { readSource, sources } from '../d3r/path.ts';
import { buildPages, pinned, selectionSql, sourcePin } from './variants.ts';

test('V1 and V0 retain the exact production bytes at their respective pins', () => {
  const pages = buildPages();
  assert.equal(pages.V1, readSource(sources.page));
  assert.equal(pages.V0, pinned(sources.page, sourcePin + '^'));
});

test('driver rewrites retain the production page suffix', () => {
  const pages = buildPages();
  const suffix = pages.V1.split('other_terms AS MATERIALIZED')[1];
  for (const name of ['V2', 'V3a', 'V3b', 'V4', 'Vf'] as const) {
    assert.equal(pages[name].split('other_terms AS MATERIALIZED')[1], suffix);
  }
  assert.doesNotMatch(selectionSql(pages, 'Vf'), /message_search_terms/);
  assert.match(selectionSql(pages, 'V2'), /cardinality\(\$3\) = 1[\s\S]*cardinality\(\$3\) <> 1/);
  assert.equal(pages.V3a.match(/LIMIT 4096/g)?.length, 2);
  assert.equal(pages.V3b.match(/LIMIT 1024/g)?.length, 2);
  assert.equal(pages.V4.match(/LIMIT least\(16384, prior.frequency\)/g)?.length, 2);
  assert.match(pages.V4, /counted\.frequency < prior\.frequency/);
});
