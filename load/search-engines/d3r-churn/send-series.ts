import { createReadStream, rmSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

export const rawSendDirectory = 'w1-k6-metrics';
export const rawSendFile = 'points.json.gz';
export const rawSendPoints = `${rawSendDirectory}/${rawSendFile}`;
export function removeRawSendPoints(out: string) {
  try { rmSync(`${out}/${rawSendPoints}`, {force: true}); }
  catch { console.error('Could not remove temporary W1 k6 points'); }
}

export const sendSeriesFile = 'w1-k6-series.json';
export const stallMs = 1000;
export const secondMs = 1000;
export const bucketAt = (atMs: number) => Math.floor(atMs / secondMs) * secondMs;

const trends = ['http_req_duration', 'http_req_waiting', 'iteration_duration'] as const;
type Trend = {count: number; maxMs: number; atLeast1s: number};
type Bucket = {
  atMs: number;
  dropped_iterations: number;
  vus: number | null;
  vus_max: number | null;
  vusMaxFirst: number | null;
  httpErrors: number;
  httpStallsOverlapping: number;
} & Record<typeof trends[number], Trend>;

function emptyBucket(atMs: number): Bucket {
  const trend = (): Trend => ({count: 0, maxMs: 0, atLeast1s: 0});
  return {atMs, dropped_iterations: 0, vus: null, vus_max: null, vusMaxFirst: null,
    httpErrors: 0, httpStallsOverlapping: 0,
    http_req_duration: trend(), http_req_waiting: trend(), iteration_duration: trend()};
}

type TimeBounds = {preparedMs: number; startMs: number; endMs: number};
type Point = {type?: string; metric?: string; data?: {time?: string; value?: number; tags?: Record<string, string>}};

export function sendPointReducer({preparedMs, startMs, endMs}: TimeBounds) {
  const buckets = new Map<number, Bucket>();
  const firstVusMaxAt = new Map<number, number>();
  let measuredStartMs = startMs;
  let skippedLines = 0;
  const bucket = (atMs: number) => {
    const key = bucketAt(atMs);
    if (!buckets.has(key)) buckets.set(key, emptyBucket(key));
    return buckets.get(key)!;
  };
  return {
    line(line: string) {
      if (!line.trim()) return;
      let point: Point;
      try { point = JSON.parse(line); }
      catch { skippedLines++; return; }
      if (point?.type !== 'Point') return;
      const {metric, data} = point;
      const gauge = metric === 'vus' || metric === 'vus_max';
      const trend = trends.find(name => name === metric);
      const sendHttp = metric === 'http_reqs' || trend === 'http_req_duration' || trend === 'http_req_waiting';
      if (!gauge && (data?.tags?.scenario !== 'step_1' ||
          (sendHttp && data.tags.name !== 'throughput_send'))) return;
      if (!gauge && !trend && metric !== 'http_reqs' && metric !== 'throughput_attempted' &&
          metric !== 'dropped_iterations') return;
      const atMs = typeof data?.time === 'string' ? Date.parse(data.time) : NaN;
      const value = data?.value;
      if (!Number.isFinite(atMs) || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        skippedLines++;
        return;
      }
      if (atMs < preparedMs || atMs > endMs) return;
      if (metric === 'throughput_attempted' || metric === 'dropped_iterations') {
        measuredStartMs = Math.min(measuredStartMs, atMs);
      }
      if (metric === 'throughput_attempted') return;
      const row = bucket(atMs);
      if (metric === 'vus' || metric === 'vus_max') {
        row[metric] = Math.max(row[metric] ?? 0, value);
        if (metric === 'vus_max') {
          const firstAt = firstVusMaxAt.get(row.atMs) ?? Infinity;
          if (atMs < firstAt || (atMs === firstAt && value < row.vusMaxFirst!)) {
            firstVusMaxAt.set(row.atMs, atMs);
            row.vusMaxFirst = value;
          }
        }
      } else if (metric === 'dropped_iterations') {
        row.dropped_iterations += value;
      } else if (metric === 'http_reqs') {
        if (data?.tags?.status !== '201') row.httpErrors += value;
      } else if (trend) {
        const summary = row[trend];
        summary.count++;
        summary.maxMs = Math.max(summary.maxMs, value);
        if (value >= stallMs) {
          summary.atLeast1s++;
          if (trend === 'http_req_duration') {
            // k6 timestamps HTTP metrics at completion. Attribute long requests to the buckets they span.
            const first = bucketAt(Math.max(preparedMs, atMs - value));
            for (let at = first; at <= row.atMs; at += secondMs) bucket(at).httpStallsOverlapping++;
          }
        }
      }
    },
    finish() {
      const rows = [...buckets.values()].filter(row => row.atMs >= bucketAt(measuredStartMs))
        .sort((a, b) => a.atMs - b.atMs);
      return {bucketMs: secondMs, stallMs, startMs: measuredStartMs, endMs, skippedLines, buckets: rows};
    },
  };
}

export type SendSeries = ReturnType<ReturnType<typeof sendPointReducer>['finish']> & {
  readError?: 'missing input' | 'incomplete gzip stream';
};

export async function readSendSeries(path: string, bounds: TimeBounds): Promise<SendSeries> {
  const reducer = sendPointReducer(bounds);
  let readError: SendSeries['readError'];
  let tail = '';
  try {
    await pipeline(createReadStream(path), createGunzip().setEncoding('utf8'), async source => {
      for await (const chunk of source) {
        const lines = (tail + chunk).split('\n');
        tail = lines.pop()!;
        for (const line of lines) reducer.line(line);
      }
    });
    reducer.line(tail);
  } catch (error) {
    readError = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing input' : 'incomplete gzip stream';
  }
  return {...reducer.finish(), readError};
}
