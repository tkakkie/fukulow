const kinds = ['Edit', 'Delete'] as const;
export type ModelKind = typeof kinds[number];

type Distribution = {p50: number; p95: number; max: number};
type OperationTiming = {
  count: number;
  latencyMs: (Distribution & {p99: number}) | null;
  latenessMs: Distribution | null;
};
type Second = {second: number; saturatedMs: number; operations: Record<ModelKind, OperationTiming>};
export type ModelTiming = {startedMonoMs: number; windowSeconds: number; sessions: number; observedMs: number; seconds: Second[]};

type Samples = {latency: number[]; lateness: number[]};
type Pending = {active: number; operations: Partial<Record<ModelKind, Samples>>};

const empty = {count: 0, latencyMs: null, latenessMs: null} as const;
const rank = (sorted: number[], fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];

function distribution(samples: number[]) {
  samples.sort((a, b) => a - b);
  return {p50: rank(samples, 0.5), p95: rank(samples, 0.95), max: samples[samples.length - 1]};
}

export function modelTiming(startedMonoMs: number, windowSeconds: number, sessions: number) {
  const seconds: Second[] = Array.from({length: windowSeconds}, (_, second) => ({
    second, saturatedMs: 0, operations: {Edit: empty, Delete: empty},
  }));
  const pending = new Map<number, Pending>();
  const windowMs = windowSeconds * 1000;
  let latest = -1;
  let busy = 0;
  let saturatedSince = 0;

  // A bucket keeps samples only while it can receive a dispatch or has operations in flight.
  function seal(second: number) {
    const bucket = pending.get(second);
    if (!bucket || bucket.active) return;
    for (const kind of kinds) {
      const samples = bucket.operations[kind];
      if (!samples) continue;
      const {latency, lateness} = samples;
      seconds[second].operations[kind] = {count: latency.length,
        latencyMs: {...distribution(latency), p99: rank(latency, 0.99)}, latenessMs: distribution(lateness)};
    }
    pending.delete(second);
  }

  function recordSaturation(completedMs: number) {
    const end = Math.min(windowMs, completedMs - startedMonoMs);
    let cursor = saturatedSince - startedMonoMs;
    while (cursor < end) {
      const second = Math.floor(cursor / 1000);
      const boundary = Math.min(end, (second + 1) * 1000);
      seconds[second].saturatedMs += boundary - cursor;
      cursor = boundary;
    }
  }

  function dispatch(kind: ModelKind, scheduledMs: number, dispatchedMs: number) {
    const second = Math.floor((dispatchedMs - startedMonoMs) / 1000);
    if (second !== latest) {
      seal(latest);
      latest = second;
    }
    const bucket = pending.get(second) ?? {active: 0, operations: {}};
    pending.set(second, bucket);
    const samples = bucket.operations[kind] ??= {latency: [], lateness: []};
    samples.lateness.push(Math.max(0, dispatchedMs - scheduledMs));
    bucket.active++;
    if (++busy === sessions) saturatedSince = dispatchedMs;
    return (completedMs: number) => {
      if (busy-- === sessions) recordSaturation(completedMs);
      samples.latency.push(completedMs - dispatchedMs);
      bucket.active--;
      if (second !== latest) seal(second);
    };
  }

  // The dispatcher drains all active operations before closing the window evidence.
  function finish(endedMonoMs: number): ModelTiming {
    seal(latest);
    return {startedMonoMs, windowSeconds, sessions, observedMs: Math.min(windowMs, endedMonoMs - startedMonoMs), seconds};
  }

  return {dispatch, finish};
}
