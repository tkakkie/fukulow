import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSourceDriftFree, buildPages, pinned, selectionSql, sourcePin, sources } from './variants.ts';

test('V1 and V0 retain the exact production bytes at their respective pins', () => {
  const pages = buildPages();
  assert.equal(pages.V1, pinned(sources.page));
  assert.equal(pages.V0, pinned(sources.page, sourcePin + '^'));
});

test('the source guard accepts the pin and the reviewed Edit revision', () => {
  assertSourceDriftFree(path => Buffer.from(pinned(path)));
  assertSourceDriftFree(path => Buffer.from(path === sources.page
    ? pinned(path) : pinned(path, '1dc80b73f5cc328c9fbc0b6e5a027f28e6dca264')));
});

test('the source guard accepts the current candidate page sources', () => {
  assertSourceDriftFree();
});

for (const source of ['engine', 'page', 'search'] as const) {
  test(`the source guard rejects drift in ${source}`, () => {
    const readCheckout = (path: string) => Buffer.from(pinned(path) + (path === sources[source] ? '\n' : ''));
    assert.throws(() => assertSourceDriftFree(readCheckout), {
      message: `Source drift at ${sources[source]}; the plans require a new pin or a reviewed revision`,
    });
  });
}

test('driver rewrites retain the production page suffix', () => {
  const pages = buildPages();
  const suffix = pages.V1.split('other_terms AS MATERIALIZED')[1];
  for (const name of ['V2', 'V3a', 'V3b', 'V4', 'Vf'] as const) {
    assert.equal(pages[name].split('other_terms AS MATERIALIZED')[1], suffix);
  }
  assert.doesNotMatch(selectionSql(pages, 'Vf'), /message_search_terms/);
  assert.equal(pages.V3a.match(/LIMIT 4096/g)?.length, 2);
  assert.equal(pages.V3b.match(/LIMIT 1024/g)?.length, 2);
  assert.equal(pages.V4.match(/LIMIT least\(16384, prior.frequency\)/g)?.length, 2);
  assert.match(pages.V4, /counted\.frequency < prior\.frequency/);
});

test('V2 emits the V1 count path exactly once, gated on multiple candidates', () => {
  const pages = buildPages();
  const prefix = 'WITH driving AS MATERIALIZED (\n';
  const suffix = '\n)\nSELECT * FROM driving;';
  const v1 = selectionSql(pages, 'V1');
  const body = v1.slice(v1.indexOf(prefix) + prefix.length, -suffix.length);
  const slowPath = body.replace('WHERE candidate.rank <= 8',
    'WHERE candidate.rank <= 8 AND (SELECT cardinality($3) <> 1)');
  const v2 = selectionSql(pages, 'V2');
  assert.equal(v2.split('FROM unnest($3::text[]) WITH ORDINALITY').length - 1, 1);
  assert.equal(v2, v1.slice(0, v1.indexOf(prefix)) + prefix +
    '    SELECT ($3::text[])[1] AS term WHERE cardinality($3) = 1\n' +
    '    UNION ALL\n    SELECT term FROM (\n' +
    slowPath.split('\n').map(line => '    ' + line).join('\n') + '\n    ) ranked' + suffix);
});
