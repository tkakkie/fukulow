import assert from 'node:assert/strict';
import test from 'node:test';
import { allPresent, censusMatches, clean, coldReads, equalCounters, fingerprintV1, positiveIo, provenCold,
  stableVisibility, sufficientM, validExactness } from './validity.ts';

test('V1 fingerprint needs every exact counter', () => {
  const expected = fingerprintV1['T4a-1-V1'];
  assert.ok(equalCounters(expected, {...expected}));
  for (const field of ['driving', 'probes', 'visits', 'selection'] as const) {
    assert.ok(!equalCounters(expected, {...expected, [field]: expected[field] + 1}));
  }
  assert.ok(!equalCounters(expected));
});

test('visibility allows exactly 0.1 percentage points and fails on either vacuum counter or stats reset', () => {
  const start = {pages: 10_000, allVisible: 9000, vacuum: 1, autovacuum: 2, statsReset: null};
  assert.ok(stableVisibility(start, {...start, allVisible: 8990}));
  assert.ok(!stableVisibility(start, {...start, allVisible: 8989}));
  assert.ok(!stableVisibility(start, {...start, vacuum: 2}));
  assert.ok(!stableVisibility(start, {...start, autovacuum: 3}));
  assert.ok(!stableVisibility(start, {...start, statsReset: 'changed'}));
});

test('cold proof needs a restart, cache drop, same postmaster, positive read time and at least half the median', () => {
  const postmaster = '2026-12-05T00:00:00.001Z';
  const proof = {restarted: true, dropped: true, postmaster};
  assert.ok(provenCold(proof, postmaster));
  assert.ok(!provenCold({...proof, restarted: false}, postmaster));
  assert.ok(!provenCold({...proof, dropped: false}, postmaster));
  assert.ok(!provenCold(proof, '2026-12-05T00:00:00.002Z'));
  assert.ok(coldReads([50, 100, 101]));
  assert.ok(!coldReads([49, 100, 101]));
  assert.ok(!coldReads([0, 0, 0]));
  assert.ok(!positiveIo({outcome: 'completed'}));
  assert.ok(positiveIo({outcome: '> 60 s'}));
});

test('unclean host, missing cells, V1 differences and census drift invalidate their checks', () => {
  const host = {lock: true, idle: true, performance: true, governors: ['performance'], errors: []};
  assert.ok(clean(host));
  for (const field of ['lock', 'idle', 'performance'] as const) assert.ok(!clean({...host, [field]: false}));
  assert.ok(!clean({...host, errors: ['ps failed']}));
  assert.ok(!allPresent(['a', 'b'], ['a']));
  assert.ok(!allPresent(['a', 'b'], ['a', 'a']));
  assert.ok(allPresent(['a', 'b'], ['b', 'a']));
  assert.ok(!validExactness({variant: 'V1', verdict: 'DIFF'}));
  assert.ok(validExactness({variant: 'V3a', verdict: 'DIFF'}));
  const expected = {chosen: {16384: 'api'}, saturated: 2};
  assert.ok(censusMatches(expected, {chosen: 'api', saturated: 2}));
  assert.ok(!censusMatches(expected, {chosen: '開発', saturated: 2}));
  assert.ok(!censusMatches(expected, {chosen: 'api', saturated: 1}));
  assert.ok(!sufficientM(2));
  assert.ok(sufficientM(3));
});
