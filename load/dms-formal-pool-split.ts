import { histogramQuantile, poolWindow, rejectedPoolEvidence, type PoolEvidence, type ValidatedPoolWindow } from './dms-formal-pool-window.ts';
import { outcomes, poolLabels, waits, waitEdges, type PoolSample } from './pool-stats-schema.ts';

const alignmentToleranceMs = 100;

function alignedOccupancy(streams: PoolSample[][]): number[] | string {
  const sums: number[] = [];
  const count = streams[0].length;
  const failure = `Misaligned pool samples (${poolLabels.join(', ')})`;
  if (streams.some(stream => stream.length !== count)) {
    return `${failure}: unequal in-window sample counts (${streams.map(stream => stream.length).join(', ')})`;
  }
  for (let i = 0; i < count; i++) {
    const rows = streams.map(stream => stream[i]);
    const timestamps = rows.map(row => row.at);
    const span = Math.max(...timestamps) - Math.min(...timestamps);
    if (span > alignmentToleranceMs) {
      return `${failure}: in-window sample ${i + 1} spans ${span} ms (maximum ${alignmentToleranceMs} ms)`;
    }
    sums.push(rows.reduce((sum, row) => sum + Number(row.fields.in_use), 0));
  }
  return sums;
}

export function splitPoolEvidence(samples: PoolSample[], from: number, to: number): PoolEvidence {
  if (samples.some(row => row.fields.version !== 3)) return rejectedPoolEvidence('Mixed pool_stats versions');
  const byPool = poolLabels.map(pool => ({ pool, rows: samples.filter(row => row.pool === pool) }));
  const missing = byPool.find(({ rows }) => !rows.length);
  if (missing) return rejectedPoolEvidence(`${missing.pool}: Missing pool_stats lines`);
  const streams: ValidatedPoolWindow[] = [];
  for (const { pool, rows } of byPool) {
    const stream = poolWindow(rows, from, to, false);
    if (!('raw' in stream)) return rejectedPoolEvidence(`${pool}: ${stream.result.reasons[0]}`);
    streams.push(stream);
  }
  const active = alignedOccupancy(streams.map(stream => stream.raw));
  if (typeof active === 'string') return rejectedPoolEvidence(active);
  const sumDelta = (key: string) => streams.reduce((sum, stream) => sum + stream.delta(key), 0);
  const acquisitions = sumDelta('wait_count');
  if (!acquisitions) return rejectedPoolEvidence('Zero acquisitions in measurement window');
  const buckets = waits.map(sumDelta);
  active.sort((a, b) => a - b);
  return {
    evidence: {
      'pool.p95': histogramQuantile(buckets, waitEdges, acquisitions, .95) / 1000,
      'pool.p99': histogramQuantile(buckets, waitEdges, acquisitions, .99) / 1000,
      'pool.activeP95': active[Math.ceil(.95 * active.length) - 1],
      'pool.peak': active[active.length - 1],
      'pool.timeouts': sumDelta('acquire_timeout'),
      ...Object.fromEntries(outcomes.map(key => [`pool.${key}`, sumDelta(key)])),
    },
    reasons: [],
    version: 3,
    window: {
      baseline: Math.min(...streams.map(stream => stream.result.window.baseline)),
      end: Math.max(...streams.map(stream => stream.result.window.end)),
      samples: active.length,
      acquisitions,
    },
  };
}
