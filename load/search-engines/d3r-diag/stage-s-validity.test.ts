import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureFingerprint, matchingCycles, sameVacuumCounts, visibleTail } from './stage-s-validity.ts';
import { fingerprintV1 } from './validity.ts';

const id = 'T1-224-V1';
const counters = fingerprintV1[id];
const mismatch = {...counters, selection: counters.selection + 1};
const visibility = {pages: 10_000, allVisible: 10_000, vacuum: 1, autovacuum: 0, statsReset: null};

test('the reused 18k fixture fingerprint must match the frozen anchor and the report', () => {
  assert.ok(fixtureFingerprint(id, [counters, counters, counters], counters));
  assert.equal(fixtureFingerprint(id, [counters, counters, mismatch], counters), false);
  assert.equal(fixtureFingerprint(id, [mismatch, mismatch, mismatch], mismatch), false);
  assert.equal(fixtureFingerprint('M-L8-224-V1', [counters, counters, counters]), false);
  assert.equal(fixtureFingerprint('M-L8-224-V1', [counters, counters, mismatch], counters), false);
});

test('the not-all-visible page difference must be within 1% of appended pages', () => {
  assert.ok(visibleTail(10_000, visibility));
  assert.equal(visibleTail(10_000, {...visibility, allVisible: 9_999}), false);
  assert.ok(visibleTail(10_000, {...visibility, pages: 10_100, allVisible: 10_001}));
  assert.equal(visibleTail(10_000, {...visibility, pages: 10_100, allVisible: 10_002}), false);
  assert.equal(visibleTail(10_000, {...visibility, pages: 10_100, allVisible: 9_998}), false);
});

test('either vacuum counter changing invalidates the level', () => {
  assert.ok(sameVacuumCounts(visibility, visibility));
  assert.equal(sameVacuumCounts(visibility, {...visibility, vacuum: 2}), false);
  assert.equal(sameVacuumCounts(visibility, {...visibility, autovacuum: 1}), false);
  assert.equal(sameVacuumCounts(visibility, {...visibility, statsReset: 'reset'}), false);
});

test('every one of the three cycles must have identical counters', () => {
  assert.ok(matchingCycles([counters, counters, counters]));
  assert.equal(matchingCycles([counters, mismatch, counters]), false);
  assert.equal(matchingCycles([counters, counters, undefined]), false);
  assert.equal(matchingCycles([counters, counters]), false);
});
