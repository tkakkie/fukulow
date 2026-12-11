import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recording } from './residual-plan.ts';
import { compactTraffic, k6Point, reconcileSends, requestRecord, sendRecorder, type K6Point } from './residual-traffic.ts';

const at = Date.parse('2026-12-10T00:00:00Z');
const raw = (metric: string, value: number, offset = 0) => JSON.stringify({type: 'Point', metric,
  data: {time: new Date(at + offset).toISOString(), value}});

test('request parser preserves issue, finish, HTTP status and the raw timeout transport code', () => {
  const send = (status: number, code = 0) => requestRecord(JSON.stringify([0, at, at + 10_000, status, code]));
  assert.deepEqual(send(0, 1050), {id: 0, issued: at, end: at + 10_000, status: 0, code: 1050, outcome: 'timeout'});
  assert.equal(send(201).outcome, '201');
  assert.equal(send(0, 1220).outcome, 'other transport');
  assert.equal(send(503, 1503).outcome, 'other status');
  assert.throws(() => requestRecord('[0,100,99,201,0]'), /bounds/);
  assert.throws(() => requestRecord('[0,"10",100,201,0]'), /fields/);
});

test('compacts k6 drops and VUs with their original timestamp while retaining Sends separately', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'residual-traffic-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'raw'), output = join(dir, 'timeline'), sends = join(dir, 'sends');
  const recorder = sendRecorder(sends);
  recorder.add(JSON.stringify([0, at, at + 5, 201, 0]));
  writeFileSync(file, [raw('vus', 5), raw('http_reqs', 1), raw('dropped_iterations', 2, 8)].join('\n'));
  const traffic = {attempted: 1, accepted: 1, dropped: 2, timeouts: 0, interrupted: 0, refused: 0, transportFailures: 0};
  const points = await compactTraffic(file, output, recorder.sends, traffic, at, at + 1000, at + 1100);
  assert.deepEqual(points, [{at, vus: 5}, {at: at + 8, drop: 2}]);
  assert.equal(JSON.parse(readFileSync(sends, 'utf8').split('\n')[1]).outcome, '201');
  assert.equal(JSON.parse(readFileSync(output, 'utf8').split('\n')[0]).evidence, false);
  assert.throws(() => reconcileSends([], points, traffic, at, at + 1000, at + 1100), /missing Send/);
  assert.throws(() => reconcileSends(recorder.sends, [], traffic, at, at + 1000, at + 1100), /timed drops/);
  assert.throws(() => k6Point(raw('vus', -1)), /invalid timed/);
  assert.throws(() => reconcileSends(recorder.sends, points, traffic, at, at + 3000, at + 3100), /missing timed active VUs/);
});

test('reconciles refused and non-timeout transport Sends and rejects interrupted iterations even with a record', () => {
  const sends = [[201, 0], [0, 1050], [503, 1503], [0, 1220]]
    .map(([status, code], id) => requestRecord(JSON.stringify([id, at, at + 5, status, code])));
  const traffic = {attempted: 4, accepted: 1, dropped: 0, timeouts: 1, interrupted: 0, refused: 1, transportFailures: 2};
  const reconcile = (summary: typeof traffic) => reconcileSends(sends, [{at, vus: 4}], summary, at, at + 1000, at + 1100);
  reconcile(traffic);
  assert.throws(() => reconcile({...traffic, interrupted: 1, refused: 0}), /interrupted Send/);
  assert.throws(() => reconcile({...traffic, refused: 2, transportFailures: 1}), /refused Send count/);
  assert.throws(() => reconcile({...traffic, transportFailures: 1}), /other transport failure count/);
});

test('zero VU points cannot fill a gap between active VU points', () => {
  const traffic = {attempted: 0, accepted: 0, dropped: 0, timeouts: 0, interrupted: 0, refused: 0, transportFailures: 0};
  const reconcile = (middleVus: number) => reconcileSends([], [
    {at, vus: 4}, {at: at + 1500, vus: middleVus}, {at: at + 3000, vus: 4},
  ], traffic, at, at + 4000, at + 4000);
  reconcile(4);
  assert.throws(() => reconcile(0), /missing timed active VUs/);
});

const baselineStart = at - recording.baselineMs;
const recordedThrough = at + 1100;

function reconcileWithPoint(point: K6Point, dropped = 0) {
  const send = requestRecord(JSON.stringify([0, at, at + 5, 201, 0]));
  const traffic = {attempted: 1, accepted: 1, dropped, timeouts: 0, interrupted: 0, refused: 0, transportFailures: 0};
  reconcileSends([send], [{at, vus: 1}, point], traffic, at, at + 1000, recordedThrough);
}

test('accepts a paused zero VU point before the recording', () => {
  reconcileWithPoint({at: baselineStart - 242, vus: 0});
});

test('rejects nonzero VU points outside either recording bound', () => {
  for (const time of [baselineStart - 1, recordedThrough + 1]) {
    assert.throws(() => reconcileWithPoint({at: time, vus: 1}), /k6 metric timestamp outside the recording/);
  }
});

test('rejects dropped iterations outside either recording bound', () => {
  for (const time of [baselineStart - 1, recordedThrough + 1]) {
    assert.throws(() => reconcileWithPoint({at: time, drop: 1}, 1), /k6 metric timestamp outside the recording/);
  }
});

test('rejects a zero VU point after the recording', () => {
  assert.throws(() => reconcileWithPoint({at: recordedThrough + 1, vus: 0}), /k6 metric timestamp outside the recording/);
});
