import assert from 'node:assert/strict';
import test from 'node:test';
import { a1, a2, dominant1394, effectiveness, exact, heapMaterial, material, noRegression, recommend } from './verdict-1394.ts';

test('D1 applies inclusive absolute and relative warm and cold thresholds', () => {
  const oracle = {warm: 30, cold: 300};
  assert.ok(!material({warm: 34.999, cold: 349.999}, oracle));
  assert.ok(material({warm: 35, cold: 300}, oracle));
  assert.ok(material({warm: 30, cold: 350}, oracle));
  assert.ok(!material({warm: 109.999, cold: 1099.999}, {warm: 100, cold: 1000}));
  assert.ok(material({warm: 110, cold: 1000}, {warm: 100, cold: 1000}));
  assert.ok(material({warm: 100, cold: 1100}, {warm: 100, cold: 1000}));
});

test('D2 includes exactly 25% heap blocks, 75% causal ratio and 50% component share', () => {
  assert.equal(heapMaterial(25, 75, null, null), true);
  assert.equal(heapMaterial(24, 76, 20, 15), true);
  assert.equal(heapMaterial(24, 76, 20, 15.001), false);
  assert.equal(dominant1394(0.5), true);
  assert.equal(dominant1394(0.49999), false);
});

test('D3 preserves all eligibility boundaries', () => {
  assert.ok(a1(12));
  assert.ok(!a1(11));
  const a2Counters = {driving: 4704, probes: 2490, visits: 21, selection: 0};
  assert.ok(a2('api', a2Counters));
  assert.ok(!a2('開発', a2Counters));
  assert.ok(!a2('api', {...a2Counters, probes: 2491}));
  assert.ok(exact(66, 0, 0));
  for (const [ok, diff, census] of [[65, 0, 0], [66, 1, 0], [66, 0, 1]]) assert.ok(!exact(ok, diff, census));
  const baseline = {warm: 100, cold: 1000, timeouts: ['2/0']};
  const edge = {warm: 112, cold: 1120, timeouts: ['2/0']};
  assert.ok(noRegression(baseline, edge));
  assert.ok(!noRegression(baseline, {...edge, warm: 112.001}));
  assert.ok(!noRegression(baseline, {...edge, cold: 1120.001}));
  assert.ok(!noRegression(baseline, {...edge, timeouts: ['3/0']}));
});

test('D4 needs at least half of both overheads and D5 applies the 2 ms tie rule', () => {
  const v1 = {warm: 100, cold: 400}, vf = {warm: 80, cold: 300};
  assert.ok(effectiveness(v1, vf, {warm: 90, cold: 350}).effective);
  assert.ok(!effectiveness(v1, vf, {warm: 90.001, cold: 350}).effective);
  assert.ok(!effectiveness(v1, vf, {warm: 90, cold: 350.001}).effective);
  const a = {variant: 'V4' as const, t1WarmReduction: 12, effective: true};
  const b = {variant: 'V3b' as const, t1WarmReduction: 10, effective: true};
  assert.equal(recommend(true, [a, b]).variant, 'V3b');
  assert.equal(recommend(true, [a, {...b, t1WarmReduction: 9.999}]).variant, 'V4');
  assert.equal(recommend(false, [a, b]).verdict, 'keep');
  assert.equal(recommend(true, [{...a, effective: false}]).verdict, 'keep');
});
