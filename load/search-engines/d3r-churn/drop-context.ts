import type { CpuSample } from '../../search-m1-results.ts';
import type { Tick } from './sampler.ts';
import { bucketAt, secondMs, sendSeriesFile, type SendSeries } from './send-series.ts';

export function dropContext(series: SendSeries, summaryDropped: number, cpu: CpuSample[], postgres: Tick[]) {
  const buckets = new Map(series.buckets.map(row => [row.atMs, row]));
  const cpuByBucket = new Map<number, CpuSample[]>();
  for (const sample of cpu) {
    const atMs = bucketAt(sample.at);
    const entries = cpuByBucket.get(atMs) ?? [];
    entries.push(sample);
    cpuByBucket.set(atMs, entries);
  }
  const ticks = postgres.map(({second, sample}) => ({second, atMs: Date.parse(sample.at)}))
    .sort((a, b) => a.atMs - b.atMs);
  const dropBuckets = series.buckets.filter(row => row.dropped_iterations > 0).map(row => {
    const {atMs, vus_max, vusMaxFirst} = row;
    const previousMax = buckets.get(atMs - secondMs)?.vus_max ?? null;
    const vusMaxGrowth = vus_max !== null && (vus_max > (vusMaxFirst ?? vus_max) ||
      (previousMax !== null && vus_max > previousMax));
    const context = [-secondMs, 0, secondMs].map(offset => ({
      atMs: atMs + offset,
      k6: buckets.get(atMs + offset) ?? null,
      cpu: cpuByBucket.get(atMs + offset) ?? [],
    }));
    return {atMs, dropped: row.dropped_iterations,
      coincidesWith: [...(vusMaxGrowth ? ['vus_max growth'] : []),
        ...(row.httpStallsOverlapping > 0 ? ['HTTP stall'] : [])],
      context, postgres: {
        before: ticks.findLast(tick => tick.atMs < atMs) ?? null,
        atOrAfter: ticks.find(tick => tick.atMs >= atMs) ?? null,
      }};
  });
  return {artifact: sendSeriesFile, summaryDropped,
    recordedDropped: dropBuckets.reduce((total, row) => total + row.dropped, 0),
    skippedLines: series.skippedLines, readError: series.readError, dropBuckets};
}

export type DropContext = ReturnType<typeof dropContext>;
