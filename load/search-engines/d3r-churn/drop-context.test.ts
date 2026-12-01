import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dropContext } from './drop-context.ts';
import { sendPointReducer } from './send-series.ts';
import type { Tick } from './sampler.ts';

test('W1 aligns drop buckets with observed VU growth, overlapping HTTP stalls and server samples', () => {
  const startMs = Date.parse('2026-12-02T00:00:00Z');
  const reducer = sendPointReducer({preparedMs: startMs - 1000, startMs, endMs: startMs + 6000});
  const add = (metric: string, offset: number, value: number) => reducer.line(JSON.stringify({
    type: 'Point', metric, data: {time: new Date(startMs + offset).toISOString(), value,
      tags: {scenario: 'step_1', name: 'throughput_send'}},
  }));
  add('vus_max', 200, 20);
  add('vus_max', 1700, 24);
  add('dropped_iterations', 1200, 1);
  add('dropped_iterations', 2200, 2);
  add('vus_max', 2500, 24);
  add('http_req_duration', 3300, 1190);
  add('dropped_iterations', 3200, 3);
  add('vus_max', 3500, 28);
  add('dropped_iterations', 4200, 4);
  add('vus_max', 4500, 28);
  const cpu = [{at: startMs + 2999, appCpu: 12, dbCpu: 11}, {at: startMs + 3000, appCpu: 21, dbCpu: 22}];
  const tick = (second: number, offset: number): Tick => ({second,
    sample: {at: new Date(startMs + offset).toISOString()}} as Tick);
  const report = dropContext(reducer.finish(), 10, cpu, [tick(300, 3050), tick(0, -20)]);
  assert.equal(report.recordedDropped, 10);
  assert.equal(report.summaryDropped, 10);
  assert.deepEqual(report.dropBuckets.map(row => row.coincidesWith),
    [['vus_max growth'], ['HTTP stall'], ['vus_max growth', 'HTTP stall'], []]);
  const drop = report.dropBuckets[1];
  assert.deepEqual(drop.context.map(row => row.atMs - startMs), [1000, 2000, 3000]);
  assert.deepEqual(drop.context.map(row => row.cpu), [[], [cpu[0]], [cpu[1]]]);
  assert.equal(drop.context[1].k6?.http_req_duration.count, 0);
  assert.equal(drop.context[2].k6?.http_req_duration.maxMs, 1190);
  assert.deepEqual(drop.postgres, {before: {second: 0, atMs: startMs - 20}, atOrAfter: {second: 300, atMs: startMs + 3050}});
});
