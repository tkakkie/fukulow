import type { Window } from './diagnostic-evidence.ts';
import type { ClientOutcome } from './diagnostic-requests.ts';
import {
  sqlTimerNames, timingNames, workerTimers, type Interval, type SendTiming, type TimingName,
} from './breakdown-timing-records.ts';

type Phases = Record<TimingName, Interval>;
const nsPerMs = 1_000_000;
const duration = ([start, end]: Interval) => (end - start) / nsPerMs;
const contains = ([start, end]: Interval, [childStart, childEnd]: Interval) => start <= childStart && childEnd <= end;
const leafTimers = [...workerTimers, 'global_wait', 'writer_checkout', ...sqlTimerNames] as const;

export function intervalCoverage(intervals: Interval[]) {
  let end = 0, unionMs = 0, sumMs = 0;
  const edges: [number, number][] = [];
  for (const span of intervals) {
    if (span[0] === span[1]) continue;
    edges.push([span[0], 1], [span[1], -1]);
  }
  edges.sort(([a, aDelta], [b, bDelta]) => a - b || aDelta - bDelta);
  let active = 0, maxConcurrent = 0;
  for (const [at, delta] of edges) {
    const elapsedMs = (at - end) / nsPerMs;
    if (active) unionMs += elapsedMs;
    sumMs += active * elapsedMs;
    end = at;
    active += delta;
    maxConcurrent = Math.max(maxConcurrent, active);
  }
  return { unionMs, sumMs, overlapMs: Math.max(0, sumMs - unionMs), maxConcurrent };
}

function describe(values: number[]) {
  values.sort((a, b) => a - b);
  const quantile = (p: number) => {
    if (!values.length) return null;
    const rank = p * (values.length - 1), lower = Math.floor(rank);
    return values[lower] + (values[Math.ceil(rank)] - values[lower]) * (rank - lower);
  };
  return { count: values.length, mean: values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null,
    p50: quantile(0.5), p95: quantile(0.95), p99: quantile(0.99) };
}

function completePhases(row: SendTiming): Phases | null {
  const phases = Object.fromEntries(row.phases.map(([name, start, end]) => [name, [start, end]])) as Phases;
  if (row.phases.length !== timingNames.length || timingNames.some(name => !phases[name])) return null;
  const { channel_wait, channel_hold, global_hold, preparation } = phases;
  return timingNames.every(name => contains(row.request, phases[name])) && channel_wait[1] <= channel_hold[0] &&
    leafTimers.every(name => contains(channel_hold, phases[name])) &&
    contains(channel_hold, preparation) && contains(channel_hold, global_hold) &&
    workerTimers.every(name => contains(preparation, phases[name])) &&
    (['writer_checkout', ...sqlTimerNames] as const).every(name => contains(global_hold, phases[name])) ? phases : null;
}

function inWindow(span: Interval, origin: number, offered: Window): Interval[] {
  const start = Math.max(span[0], (offered.start - origin) * nsPerMs);
  const end = Math.min(span[1], (offered.end - origin) * nsPerMs);
  return end > start ? [[start, end]] : [];
}

export function summarizeSendTiming(records: SendTiming[], outcomes: ClientOutcome[], offered: Window | null,
  committed: number | null, invalid: number) {
  const byId = new Map(outcomes.filter(row => row.scenario === 'send').map(row => [row.id, row]));
  const unique = new Set<string>();
  const origins = new Set(records.map(row => row.origin_ms));
  const fresh: Phases[] = [];
  const badIds: string[] = [];
  let matched = 0, freshCommits = 0;
  for (const row of records) {
    const client = byId.get(row.id);
    if (unique.has(row.id) || !client || (client.status !== 0 && client.status !== row.status)) badIds.push(row.id);
    else if (client.status === 201) {
      matched++;
      const phases = row.fresh ? completePhases(row) : null;
      if (phases) fresh.push(phases);
      else badIds.push(row.id);
    }
    unique.add(row.id);
    if (row.fresh) freshCommits++;
  }
  const accepted = [...byId.values()].filter(row => row.status === 201).length;
  const valid = invalid === 0 && origins.size === 1 && badIds.length === 0 && matched === accepted &&
    fresh.length > 0 && freshCommits === committed;
  const ids = { accepted, matched, complete: fresh.length, freshCommits, records: records.length,
    invalid, mismatches: badIds.length, examples: badIds.slice(0, 5), origins: origins.size };
  const phaseMs = Object.fromEntries(timingNames.map(name => [name, describe(fresh.map(row => duration(row[name])))])) as
    Record<TimingName, ReturnType<typeof describe>>;
  const children = fresh.map(row => ({ holdMs: duration(row.channel_hold), ...intervalCoverage(leafTimers.map(name => row[name])) }));
  const phaseIntervals = (name: TimingName) => records.flatMap(row => row.phases.flatMap(([phase, start, end]): Interval[] =>
    phase === name ? [[start, end]] : []));
  const holds = phaseIntervals('channel_hold');
  const origin = origins.values().next().value;
  const coverage = (spans: Interval[]) => offered && origins.size === 1 && origin !== undefined
    ? intervalCoverage(spans.flatMap(span => inWindow(span, origin, offered))) : null;
  const channelInWindow = coverage(holds);
  return { valid, ids, phaseMs, holds: holds.length, observedChannelHoldMs: describe(holds.map(duration)),
    sampledRequestMs: describe(records.map(row => duration(row.request))),
    channelInWindow, requestsInWindow: coverage(records.map(row => row.request)),
    channelBusyPercent: channelInWindow && offered && 100 * channelInWindow.unionMs / (offered.end - offered.start),
    acceptedInWindow: offered ? outcomes.filter(row => row.scenario === 'send' && row.status === 201 &&
      row.at >= offered.start && row.at < offered.end).length : null,
    childSumMs: describe(children.map(row => row.sumMs)),
    childOverlapMs: describe(children.map(row => row.overlapMs)),
    unexplainedMs: describe(children.map(row => row.holdMs - row.sumMs)),
    outsideChildrenMs: describe(children.map(row => row.holdMs - row.unionMs)),
    preparationOutsideWorkerMs: describe(fresh.map(row =>
      duration(row.preparation) - intervalCoverage(workerTimers.map(name => row[name])).unionMs)),
  };
}
