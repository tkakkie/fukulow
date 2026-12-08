import { setTimeout as delay } from 'node:timers/promises';
import { elapsedWall, logs } from './diagnostics.ts';
import { g3, poolCutToleranceMs } from './plan.ts';
import { enclosingCuts, histogramDelta, poolCuts, poolResources } from './pool.ts';
import { checkedTicks, collectTicks, cpuIntervals, processProbe } from './process-series.ts';
import { watchChannel } from './watch.ts';
import { fixed, sender, type Context } from './write-load.ts';
import { impactSlots, impactLanes, type Scale } from './workload.ts';
import { together } from './memory-arms.ts';

type Receipt = {seq: number; id: string; atMs: number};
type Watcher = {member: number; channel: number; receipts: Receipt[]};

export function deliveryLatencies(watchers: Watcher[], result: Awaited<ReturnType<typeof fixed>>) {
  const deliveries: number[] = [];
  const starts = new Map(result.requests.map(row => [`${row.operation}/${row.scheduledMs}`, row.startedMs]));
  const sent = result.accepted.filter(row => row.slot.operation === 'send');
  const index = new Map(sent.map(row => [`${row.slot.channel}/${row.entry.message.version}`, row]));
  let watcherError = false;
  for (const watcher of watchers) {
    for (const receipt of watcher.receipts) {
      const send = index.get(`${watcher.channel}/${receipt.seq}`);
      if (!send || receipt.id !== send.entry.message.id) { watcherError = true; continue; }
      if (!send.slot.measured || watcher.member === send.slot.member) continue;
      const start = starts.get(`send/${send.slot.atMs}`);
      if (start === undefined || start === null || receipt.atMs < result.zero + start) watcherError = true;
      else deliveries.push(receipt.atMs - result.zero - start);
    }
  }
  return {deliveryMs: deliveries, watcherError};
}

export async function impactArm(context: Context, profile: Scale, mixed: boolean, native: boolean) {
  const {stack, fixture, generation, signal} = context;
  const {channels, sockets, warmupSeconds, measuredSeconds} = profile.impact;
  const armStarted = elapsedWall();
  const watchers: (Watcher & {watch: Awaited<ReturnType<typeof watchChannel>>})[] = [];
  try {
    for (let first = 0; first < sockets; first += 10) {
      const batch = Array.from({length: Math.min(10, sockets - first)}, async (_, i) => {
        const member = first + i, channel = member % channels;
        const receipts: Receipt[] = [];
        const watch = await watchChannel(stack.base, fixture.organization, fixture.channels[channel], generation,
          fixture.heads[channel], fixture.tokens[member], signal, (event, atMs) => {
            if (event.kind === 'create') receipts.push({seq: event.seq, id: event.message.id, atMs});
          });
        watchers.push({member, channel, receipts, watch});
        if (watch.acknowledged !== fixture.heads[channel]) throw new Error('Watcher began at the wrong position');
      });
      const outcomes = await Promise.allSettled(batch);
      if (outcomes.some(row => row.status === 'rejected')) return {accepted: [], raw: {watcherError: true}};
      signal.throwIfAborted();
    }
    const probe = await processProbe(stack, native, signal);
    const send = sender(context);
    const slots = impactSlots(profile, mixed);
    const zero = performance.now() + 100;
    const start = zero + warmupSeconds * 1000;
    const end = start + measuredSeconds * 1000;
    const wallFrom = performance.timeOrigin + start;
    const sampler = collectTicks(start, 1000, () => end, signal, probe.impact);
    const job = fixed(context, send, slots, 'typical',
      Object.fromEntries(impactLanes(profile, mixed).map(lane => [lane.operation, lane.rate])),
      end - zero + g3.tailSeconds * 1000, zero);
    const [ticks, result] = await together(sampler, job);
    const counts = Array<number>(channels).fill(0);
    result.accepted.forEach(({slot}) => counts[slot.channel]++);
    const waits = await Promise.allSettled(watchers.map(({watch, channel}) => watch.received(counts[channel])));
    for (const {watch} of watchers) watch.close();
    signal.throwIfAborted();
    const {deliveryMs, watcherError} = deliveryLatencies(watchers, result);
    const drained = elapsedWall();
    await delay(poolCutToleranceMs, undefined, {signal});
    const cuts = poolCuts(logs(stack.app, armStarted - 30_000));
    const wallTo = wallFrom + measuredSeconds * 1000;
    const enclosed = enclosingCuts(cuts, wallFrom, wallTo);
    const poolHistogramEnclosing = histogramDelta(enclosed);
    const poolCutOverhang = enclosed.flatMap(rows => rows.length ? [{pool: rows[0].pool,
      beforeMs: wallFrom - rows[0].at, afterMs: rows.at(-1)!.at - wallTo}] : []);
    const throughDrain = enclosingCuts(cuts, wallFrom, drained);
    const poolTimeouts = throughDrain.every(rows => rows.length) ?
      throughDrain.reduce((total, rows) => total + rows.at(-1)!.timeouts, 0) : undefined;
    const cells = checkedTicks(ticks, start, 1000, measuredSeconds + 1, 3);
    const timestamps = ticks.map(row => (row.started + row.finished) / 2);
    return {accepted: result.accepted.map(row => row.entry), raw: {
      ...await probe.health(),
      requests: result.requests, ticks, poolCuts: cuts, wallFrom, wallTo, poolHistogramEnclosing, poolCutOverhang,
      ...poolResources(enclosed), poolTimeouts, deliveryMs,
      watcherError: watcherError || waits.some(row => row.status === 'rejected'),
      appCpu: cells && cpuIntervals(cells, timestamps, 0), dbCpu: cells && cpuIntervals(cells, timestamps, 1),
      rss: cells?.slice(1).map(row => row[2]),
    }};
  } finally {
    for (const {watch} of watchers) watch.close();
  }
}

export function cpuChange(baseline: number[] | undefined, mixed: number[] | undefined) {
  const mean = (rows: number[] | undefined) => rows?.length && rows.every(Number.isFinite) ?
    rows.reduce((sum, value) => sum + value, 0) / rows.length : undefined;
  const from = mean(baseline), to = mean(mixed);
  return {baselineCores: from, mixedCores: to, deltaCores: from !== undefined && to !== undefined ? to - from : undefined,
    deltaPercent: from && to !== undefined ? 100 * (to / from - 1) : undefined};
}
