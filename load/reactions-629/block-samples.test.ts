import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeBlockSamples, type BlockSample } from './block-samples.ts';
import type { PageRead } from './http-replay.ts';

test('block summary matches the raw judge inputs', () => {
  const rest = (status: number, transportError: boolean, ms?: number, positions: PageRead['positions'] = []): PageRead => ({
    ms, positions,
    outcome: { surface: 'rest-50', status, afterSeq: 10, throughSeq: 60, requested: 50, positions, transportError },
  });
  const event = (bytes: number) => ({ seq: 11, kind: 'reaction' as const, bytes, hydrated: true });
  const samples: BlockSample[] = [
    rest(200, false, 1 + Number.EPSILON, [event(12), event(800)]),
    rest(499, false, 2),
    rest(500, false),
    rest(503, true, 3),
    rest(0, true, 4),
    { positions: [event(200)], ms: 5, outcome: { surface: 'websocket', transportError: true,
      afterSeq: 10, positions: [event(200)], caughtUpSeq: null, expectedDepth: 50 } },
    { ms: -0 },
  ];
  const summary = summarizeBlockSamples(samples);
  assert.deepEqual([...summary.ms], samples.map(sample => sample.ms ?? NaN));
  assert.equal(summary.http5xx, samples.filter(({ outcome }) =>
    outcome && 'status' in outcome && outcome.status >= 500).length);
  assert.equal(summary.maxReactionEventBytes, samples.reduce((max, sample) =>
    sample.positions?.reduce((value, position) => Math.max(value, position.bytes), max) ?? max, 0));
});

test('block summary defaults to zero for empty blocks and refill timings', () => {
  for (const values of [[], [1, 2]]) {
    assert.deepEqual(summarizeBlockSamples(values.map(ms => ({ ms }))), {
      ms: new Float64Array(values), http5xx: 0, maxReactionEventBytes: 0,
    });
  }
});
