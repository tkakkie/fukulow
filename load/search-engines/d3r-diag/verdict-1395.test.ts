import assert from 'node:assert/strict';
import test from 'node:test';
import { attribution, earliest, linearFit, marginal, risk } from './verdict-1395.ts';

test('risk boundaries include 1600, 2000 cold, 1000 warm and a timeout anywhere', () => {
  assert.equal(risk([1599], [999], false), 'SAFE');
  assert.equal(risk([1599, 1600], [], false), 'AT RISK');
  assert.equal(risk([1999], [], false), 'AT RISK');
  assert.equal(risk([2000], [], false), 'OUT');
  assert.equal(risk([1], [1000], false), 'AT RISK');
  assert.equal(risk([1], [1], true), 'OUT');
});

test('attribution, marginal materiality and earliest risk use frozen boundaries', () => {
  assert.deepEqual(attribution({a: 0.249, b: 0.25, c: 0.399, d: 0.40}).map(a => [a.component, a.dominant]),
    [['b', false], ['c', false], ['d', true]]);
  assert.equal(marginal(1099, 1000).material, false);
  assert.equal(marginal(1100, 1000).material, true);
  assert.equal(marginal(101, 1).material, true);
  assert.equal(marginal(1319, 1200).material, false);
  assert.deepEqual(earliest([{level: 254, risk: 'OUT'}, {level: 29, risk: 'AT RISK'}, {level: 8, risk: 'SAFE'}]),
    {atRisk: 29, out: 254});
  assert.deepEqual(earliest([]), {atRisk: 'none', out: 'none'});
});

test('report-only least squares includes R² and rejects degenerate points', () => {
  assert.deepEqual(linearFit([{x: 1, y: 3}, {x: 2, y: 5}, {x: 3, y: 7}]), {n: 3, slope: 2, intercept: 1, rSquared: 1});
  assert.equal(linearFit([{x: 2, y: 4}, {x: 2, y: 6}]), null);
});
