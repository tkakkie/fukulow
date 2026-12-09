import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { readSendSeries, sendPointReducer } from './send-series.ts';

const epoch = Date.parse('2026-12-02T00:00:00Z');
const bounds = {preparedMs: epoch - 1900, startMs: epoch + 100, endMs: epoch + 2190};
const send = {scenario: 'step_1', name: 'throughput_send', status: '201'};
const point = (metric: string, offset: number, value: number, tags: Record<string, string> = send) => JSON.stringify({
  type: 'Point', metric, data: {time: new Date(epoch + offset).toISOString(), value, tags},
});

test('W1 buckets sum drops and errors, retain VU gauges and summarize all three latency metrics', () => {
  const reducer = sendPointReducer(bounds);
  [
    point('vus_max', 1800, 26, {}), point('vus_max', 1200, 21, {}),
    point('vus', 1300, 19, {}), point('vus', 1600, 17, {}),
    point('vus', -900, 90), point('vus', 2200, 99),
    point('dropped_iterations', 1100, 3), point('dropped_iterations', 1099, 1),
    point('http_req_duration', 1200, 18.5), point('http_req_duration', 1980, 1000),
    point('http_req_waiting', 1200, 12), point('http_req_waiting', 1980, 999.9),
    point('iteration_duration', 1210, 20), point('iteration_duration', 1990, 1005),
    point('http_reqs', 1300, 1), point('http_reqs', 1400, 1, {...send, status: '503'}),
    point('http_reqs', 1500, 1, {...send, status: '0'}),
    point('iteration_duration', 1590, 5000, {...send, scenario: 'teardown'}),
    point('http_req_duration', 1600, 9000, {...send, name: 'revoke'}),
    point('dropped_iterations', 1600, 99, {...send, scenario: 'step_2'}),
    point('http_req_duration', 2180, 10),
    point('throughput_attempted', 80, 1),
  ].forEach(reducer.line);
  const series = reducer.finish();
  assert.equal(series.startMs, epoch + 80);
  assert.deepEqual(series.buckets.map(row => row.atMs), [epoch, epoch + 1000, epoch + 2000]);
  assert.equal(series.buckets[0].httpStallsOverlapping, 1);
  assert.deepEqual(series.buckets[1], {
    atMs: epoch + 1000, dropped_iterations: 4, vus: 19, vus_max: 26, vusMaxFirst: 21, httpErrors: 2,
    httpStallsOverlapping: 1, http_req_duration: {count: 2, maxMs: 1000, atLeast1s: 1},
    http_req_waiting: {count: 2, maxMs: 999.9, atLeast1s: 0},
    iteration_duration: {count: 2, maxMs: 1005, atLeast1s: 1},
  });
  assert.equal(series.buckets[2].http_req_duration.count, 1);
  assert.equal(series.buckets[2].vus, null);
});

test('W1 artifact size scales with seconds rather than Sends and excludes input tags', () => {
  const reducer = sendPointReducer(bounds);
  const tagged = {...send, name: 'throughput_send', url: 'do-not-retain-this-identifier'};
  const line = point('http_req_duration', 201, 12, tagged);
  for (let index = 0; index < 180_000; index++) reducer.line(line);
  const series = reducer.finish();
  assert.equal(series.buckets.length, 1);
  assert.equal(series.buckets[0].http_req_duration.count, 180_000);
  const encoded = JSON.stringify(series);
  assert.ok(Buffer.byteLength(encoded) < 600);
  assert.doesNotMatch(encoded, /do-not-retain|throughput_send|step_1/);
});

test('W1 reads out-of-order points across malformed lines and preserves complete lines from a truncated gzip', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'w1-series-'));
  t.after(() => rmSync(dir, {recursive: true}));
  const path = join(dir, 'points.json.gz');
  const later = point('dropped_iterations', 1500, 2);
  const earlier = point('dropped_iterations', 500, 1);
  const input = gzipSync([later, 'broken line', earlier, '{ "type": "Point"'].join('\n'));
  writeFileSync(path, input);
  const complete = await readSendSeries(path, bounds);
  assert.equal(complete.readError, undefined);
  assert.equal(complete.skippedLines, 2);
  assert.deepEqual(complete.buckets.map(row => [row.atMs, row.dropped_iterations]), [[epoch, 1], [epoch + 1000, 2]]);
  writeFileSync(path, input.subarray(0, -8));
  const partial = await readSendSeries(path, bounds);
  assert.equal(partial.readError, 'incomplete gzip stream');
  assert.deepEqual(partial.buckets, complete.buckets);
});
