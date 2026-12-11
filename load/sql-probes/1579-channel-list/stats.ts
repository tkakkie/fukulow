import { nearestRank } from '../../harness-core/nearest-rank.ts';

export function latency(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50: nearestRank(sorted, 0.5)!, p95: nearestRank(sorted, 0.95)!, p99: nearestRank(sorted, 0.99)! };
}
export type Latency = ReturnType<typeof latency>;
