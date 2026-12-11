import assert from 'node:assert/strict';
import { appendFileSync, createReadStream, createWriteStream, writeFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { walTimeoutCode } from './wal-send-outcome.ts';
import { recording } from './residual-plan.ts';
import { walLabel } from './wal-check-report.ts';

export const requestPrefix = 'RESIDUAL_SEND ';
export type Send = {id: number; issued: number; end: number; status: number; code: number;
  outcome: '201' | 'timeout' | 'other transport' | 'other status'};
export type K6Point = {at: number; drop: number} | {at: number; vus: number};

export function requestRecord(line: string): Send {
  const fields: unknown = JSON.parse(line);
  assert.ok(Array.isArray(fields) && fields.length === 5 && fields.every(value => Number.isSafeInteger(value) && value >= 0),
    'invalid residual request fields');
  const [id, issued, end, status, code] = fields;
  assert.ok(issued > 0 && end >= issued && status <= 599, 'invalid residual request bounds');
  const outcome = status === 201 ? '201' : status !== 0 ? 'other status' : code === walTimeoutCode ? 'timeout' : 'other transport';
  return {id, issued, end, status, code, outcome};
}

export function k6Point(line: string): K6Point | undefined {
  const {type, metric, data} = JSON.parse(line);
  if (type !== 'Point' || (metric !== 'dropped_iterations' && metric !== 'vus')) return;
  const at = Date.parse(data.time), value = data.value;
  assert.ok(Number.isFinite(at) && Number.isSafeInteger(value) && value >= 0, 'invalid timed k6 metric');
  return metric === 'vus' ? {at, vus: value} : {at, drop: value};
}

export function reconcileSends(sends: Send[], points: K6Point[],
  traffic: {attempted: number; accepted: number; dropped: number; timeouts: number; interrupted: number;
    refused: number; transportFailures: number}, start: number, arrivalsEnd: number, recordedThrough: number) {
  assert.equal(traffic.interrupted, 0, 'interrupted Send iterations');
  assert.equal(sends.length, traffic.attempted, 'missing Send records');
  assert.equal(new Set(sends.map(s => s.id)).size, sends.length, 'duplicate Send IDs');
  assert.ok(sends.every(s => s.issued >= start && s.issued < arrivalsEnd + recording.maxJitterMs && s.end <= recordedThrough), 'Send timestamps outside the recorded window');
  const counts = {'201': 0, timeout: 0, 'other status': 0, 'other transport': 0};
  for (const send of sends) counts[send.outcome]++;
  assert.equal(counts['201'], traffic.accepted, '201 count differs from k6 summary');
  assert.equal(counts.timeout, traffic.timeouts, '1050 count differs from k6 summary');
  assert.equal(counts['other status'], traffic.refused, 'refused Send count differs from k6 summary');
  assert.equal(counts['other transport'], traffic.transportFailures - traffic.timeouts,
    'other transport failure count differs from k6 summary');
  assert.equal(points.reduce((sum, point) => sum + ('drop' in point ? point.drop : 0), 0), traffic.dropped,
    'timed drops differ from k6 summary');
  const baselineStart = start - recording.baselineMs;
  // k6 can sample zero active VUs while paused before the baseline starts.
  assert.ok(points.every(point => point.at <= recordedThrough &&
    (point.at >= baselineStart || ('vus' in point && point.vus === 0))),
    'k6 metric timestamp outside the recording');
  const vuTimes = points.filter(point => 'vus' in point && point.vus > 0 && point.at >= start && point.at < arrivalsEnd)
    .map(point => point.at).sort((a, b) => a - b);
  const edges = [start, ...vuTimes, arrivalsEnd];
  assert.ok(vuTimes.length > 0 && edges.slice(1).every((at, i) => at - edges[i] <= 2 * recording.periodMs + recording.maxJitterMs),
    'missing timed active VUs');
}

export function sendRecorder(path: string) {
  const sends: Send[] = [];
  const header = JSON.stringify({label: walLabel, evidence: false}) + '\n';
  let bytes = Buffer.byteLength(header);
  writeFileSync(path, header, {flag: 'wx', mode: 0o600});
  return {sends, add(line: string) {
    const send = requestRecord(line);
    const encoded = JSON.stringify(send) + '\n';
    bytes += Buffer.byteLength(encoded);
    assert.ok(bytes <= recording.compactTrafficBytes * 0.75, 'compact Send output exceeded its disk budget');
    appendFileSync(path, encoded);
    sends.push(send);
  }};
}

export async function compactTraffic(raw: string, output: string, sends: Send[],
  traffic: Parameters<typeof reconcileSends>[2], start: number, arrivalsEnd: number, recordedThrough: number, signal?: AbortSignal) {
  const points: K6Point[] = [];
  for await (const line of createInterface({input: createReadStream(raw, {signal}), crlfDelay: Infinity})) {
    const point = k6Point(line);
    if (point) points.push(point);
    assert.ok(points.length <= traffic.attempted + traffic.dropped + 1000, 'too many timed k6 points');
  }
  reconcileSends(sends, points, traffic, start, arrivalsEnd, recordedThrough);
  function* lines() {
    let bytes = 0;
    for (const row of [{label: walLabel, evidence: false}, ...points]) {
      const line = JSON.stringify(row) + '\n';
      bytes += Buffer.byteLength(line);
      assert.ok(bytes <= recording.compactTrafficBytes * 0.25, 'compact k6 output exceeded its disk budget');
      yield line;
    }
  }
  await pipeline(lines(), createWriteStream(output, {flags: 'wx', mode: 0o600}), {signal});
  return points;
}
