import type { RequestSample } from './replay.ts';

export function union(intervals: Array<{ start: number; end: number }>) {
  let end = -Infinity;
  let duration = 0;
  for (const interval of [...intervals].sort((a, b) => a.start - b.start)) {
    duration += Math.max(0, interval.end - Math.max(interval.start, end));
    end = Math.max(end, interval.end);
  }
  return duration;
}

export function setTimes(requests: RequestSample[]) {
  return {
    sumMs: requests.reduce((sum, row) => sum + row.end - row.start, 0),
    unionMs: union(requests),
    headersSumMs: requests.reduce((sum, row) => sum + row.headers - row.start, 0),
    headersUnionMs: union(requests.map(({ start, headers }) => ({ start, end: headers }))),
    upstreamSumMs: requests.every((row) => row.proxy?.upstreamMs != null)
      ? requests.reduce((sum, row) => sum + (row.proxy?.upstreamMs ?? 0), 0) : null,
  };
}

function describe(values: number[], percentile: number) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length, mean: sorted.reduce((a, b) => a + b, 0) / sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.50) - 1],
    tail: sorted[Math.ceil(sorted.length * percentile) - 1],
  };
}

export function distribution(values: number[]) {
  const row = describe(values, 0.95);
  if (!row) return null;
  const { tail, ...summary } = row;
  return { ...summary, p95: tail };
}

export function timingDistribution(values: number[]) {
  const row = describe(values, 0.90);
  if (!row) return null;
  const { tail, ...summary } = row;
  return { ...summary, p90: tail };
}

export const ttfb = (request: RequestSample) => request.headers - request.start;
export const contention = (parallel: RequestSample, isolated: RequestSample) => ttfb(parallel) - ttfb(isolated);

export function transfer(paced: RequestSample, fast: RequestSample) {
  const bodyTime = (request: RequestSample) => request.end - request.headers;
  const pacedUpstream = paced.proxy?.upstreamMs;
  const fastUpstream = fast.proxy?.upstreamMs;
  return {
    headersDeltaMs: ttfb(paced) - ttfb(fast),
    bodyDeltaMs: bodyTime(paced) - bodyTime(fast),
    endDeltaMs: paced.end - paced.start - (fast.end - fast.start),
    upstreamDeltaMs: pacedUpstream == null || fastUpstream == null ? null : pacedUpstream - fastUpstream,
    bytesDelta: paced.bytes - fast.bytes,
  };
}

export const c7Bound = (a: number) => Math.max(a * 1.10, a + 3);
