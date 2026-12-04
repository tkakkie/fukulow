import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelTiming } from './model-timing.ts';
import { recordGroup, sessionEvidence } from './session-evidence.ts';

test('MODEL timing uses dispatch seconds, operation kinds and nearest-rank percentiles', () => {
  const start = 100;
  const timing = modelTiming(start, 3, 64);
  const completeEdits = Array.from({length: 50}, (_, index) => {
    const dispatched = start + 20 * index;
    return timing.dispatch('Edit', dispatched - index / 2, dispatched);
  });
  const completeDelete = timing.dispatch('Delete', start + 995, start + 1000);
  completeEdits.forEach((complete, index) => complete(start + 1000 + index));
  completeDelete(start + 1050);
  const result = timing.finish(start + 3000);
  const empty = {count: 0, latencyMs: null, latenessMs: null};
  assert.deepEqual(result.seconds, [
    {second: 0, saturatedMs: 0, operations: {Edit: {count: 50,
      latencyMs: {p50: 525, p95: 962, p99: 1000, max: 1000}, latenessMs: {p50: 12, p95: 23.5, max: 24.5}}, Delete: empty}},
    {second: 1, saturatedMs: 0, operations: {Edit: empty, Delete: {count: 1,
      latencyMs: {p50: 50, p95: 50, p99: 50, max: 50}, latenessMs: {p50: 5, p95: 5, max: 5}}}},
    {second: 2, saturatedMs: 0, operations: {Edit: empty, Delete: empty}},
  ]);
});

test('MODEL saturation sums busy spans across second boundaries and clips at the window end', () => {
  const start = 100;
  const timing = modelTiming(start, 3, 2);
  const dispatch = (offset: number) => timing.dispatch('Edit', start + offset, start + offset);
  const first = dispatch(800);
  const second = dispatch(900);
  first(start + 1150);
  const third = dispatch(1250);
  second(start + 1950);
  const fourth = dispatch(2600);
  third(start + 3150);
  fourth(start + 3300);
  const result = timing.finish(start + 3300);
  assert.equal(result.observedMs, 3000);
  assert.deepEqual(result.seconds.map(row => row.saturatedMs), [100, 850, 400]);
  assert.equal(result.seconds[2].operations.Edit.latencyMs?.max, 700);
});

test('MODEL timing still captures the final second after capped SQL groups are omitted', () => {
  const groups = {snapshots: [], other: [], failures: [], omitted: 0};
  sessionEvidence.run(groups, () => {
    for (let i = 0; i < 4097; i++) recordGroup('W2 MODEL', performance.now());
    const timing = modelTiming(0, 3600, 16);
    timing.dispatch('Delete', 3_599_200, 3_599_210)(3_599_240);
    const result = timing.finish(3_600_000);
    assert.equal(groups.other.length, 4096);
    assert.equal(groups.omitted, 1);
    assert.equal(result.seconds.length, 3600);
    assert.deepEqual(result.seconds.at(-1)?.operations.Delete, {count: 1,
      latencyMs: {p50: 30, p95: 30, p99: 30, max: 30}, latenessMs: {p50: 10, p95: 10, max: 10}});
  });
});
