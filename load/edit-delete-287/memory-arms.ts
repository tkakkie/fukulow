import { setTimeout as delay } from 'node:timers/promises';
import { checkedTicks, collectTicks, peakSampleMs, processProbe, processSampleMs } from './process-series.ts';
import { elapsedWall, logs, throughput } from './diagnostics.ts';
import { enclosingCuts, poolCuts, poolResources } from './pool.ts';
import { fixed, sender, type Context } from './write-load.ts';
import { peakSlot, steadySlots, type Scale } from './workload.ts';
import { operations, type Operation } from './plan.ts';
import type { Accepted } from './traffic.ts';

const wall = (monotonic: number) => performance.timeOrigin + monotonic;

export async function peakArm(context: Context, profile: Scale, kind: 'maximum' | 'expansion', operation: Operation,
  native: boolean) {
  const {stack, signal} = context;
  const {count, inFlight} = profile.peak;
  const send = sender(context);
  const probe = await processProbe(stack, native, signal);
  const [idleAnon] = await probe.anon();
  const outcomes: {index: number; elapsedMs: number; status: number | null; error: string | null}[] = [];
  const accepted: Accepted[] = [];
  const zero = performance.now() + 100;
  let end = Infinity;
  const sampling = collectTicks(zero + peakSampleMs, peakSampleMs, () => end, signal, probe.anon);
  void sampling.catch(() => {});
  try {
    await delay(Math.ceil(zero - performance.now()), undefined, {signal});
    const lanes = Array.from({length: inFlight}, async (_, lane) => {
      for (let index = lane; index < count; index += inFlight) {
        signal.throwIfAborted();
        const start = performance.now();
        const {status, error, accepted: entry} = await send(peakSlot(profile, operation, index), kind);
        outcomes.push({index, elapsedMs: performance.now() - start, status, error});
        if (entry) accepted.push(entry);
      }
    });
    const results = await Promise.allSettled(lanes);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  } finally {
    end = performance.now();
    await sampling;
  }
  const ticks = await sampling;
  const totalMs = end - zero;
  const anonBytes = checkedTicks(ticks, zero + peakSampleMs, peakSampleMs, Math.floor(totalMs / peakSampleMs), 1)?.map(row => row[0]);
  await delay(1150, undefined, {signal});
  const pool = poolCuts(logs(stack.app, wall(zero) - 2000));
  const latencyMs = outcomes.map(row => row.elapsedMs);
  const errorCount = count - accepted.length;
  return {accepted, raw: {...await probe.health(), idleAnon, anonBytes, totalMs, outcomes, ticks, pool,
    latencyMs, errorCount, diagnostic: throughput(latencyMs, accepted.length, totalMs,
      outcomes.filter(row => row.status === 429 || row.status === 503).length, {cuts: pool.filter(cut => cut.pool === 'send_admitted')})}};
}

export async function steadyArm(context: Context, profile: Scale, native: boolean) {
  const {stack, signal} = context;
  const {warmupSeconds, measuredSeconds, lanes} = profile.steady;
  const send = sender(context);
  const probe = await processProbe(stack, native, signal);
  const zero = performance.now() + 100;
  const start = zero + warmupSeconds * 1000;
  const end = start + measuredSeconds * 1000;
  const sampler = collectTicks(zero + processSampleMs, processSampleMs, () => end, signal, probe.rss);
  const job = fixed(context, send, steadySlots(profile), 'maximum',
    Object.fromEntries(lanes.map(lane => [lane.operation, lane.rate])), end - zero, zero);
  const [ticks, result] = await together(sampler, job);
  const rss = checkedTicks(ticks.slice(warmupSeconds), start + processSampleMs, processSampleMs, measuredSeconds, 1)?.map(row => row[0]);
  await delay(1150, undefined, {signal});
  const pool = poolCuts(logs(stack.app, wall(zero) - 2000));
  const requests = result.requests;
  const measured = requests.filter(row => row.scheduledMs >= warmupSeconds * 1000);
  const accepted = result.accepted.filter(row => row.slot.measured).length;
  const summarize = (rows: typeof measured, completed: number, writer: object) =>
    throughput(rows.flatMap(row => row.completedMs !== null && (row.status === 200 || row.status === 201) ?
      [row.completedMs - row.scheduledMs] : []), completed, measuredSeconds * 1000,
    rows.filter(row => row.status === 429 || row.status === 503).length, writer);
  const writer = {cuts: pool.filter(cut => cut.pool === 'send_admitted'),
    ...poolResources(enclosingCuts(pool, wall(start), wall(end)))};
  return {accepted: result.accepted.map(row => row.entry), raw: {...await probe.health(), rss, ticks, pool, requests,
    diagnostic: {total: summarize(measured, accepted, writer), byOperation: Object.fromEntries(operations.map(operation =>
      [operation, summarize(measured.filter(row => row.operation === operation),
        result.accepted.filter(row => row.slot.measured && row.slot.operation === operation).length, {})]))},
    warmupSeconds, measuredSeconds, collectedAt: elapsedWall()}};
}

export async function together<A, B>(a: Promise<A>, b: Promise<B>): Promise<[A, B]> {
  const [first, second] = await Promise.allSettled([a, b]);
  if (first.status === 'rejected') throw first.reason;
  if (second.status === 'rejected') throw second.reason;
  return [first.value, second.value];
}
