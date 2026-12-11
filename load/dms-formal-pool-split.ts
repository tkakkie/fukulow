import { histogramQuantile, poolSequenceReason, rejectedPoolEvidence, validatePoolWindow, type PoolEvidence, type ValidatedPoolWindow } from './dms-formal-pool-window.ts';
import { outcomes, poolLabels, waits, waitEdges, type PoolSample } from './pool-stats-schema.ts';

const alignmentToleranceMs = 100;

function alignedWindow(samples: PoolSample[], from: number, to: number): PoolSample[][] | string {
  // Validate each stream's original log order before merging by timestamp.
  const groups: PoolSample[][] = [];
  for (const row of samples.toSorted((a, b) => a.at - b.at)) {
    const group = groups.at(-1);
    if (group && row.at - group.at(-1)!.at <= alignmentToleranceMs) group.push(row);
    else groups.push([row]);
  }
  // A tick straddling an edge can serve as that edge's counter sample.
  const start = groups.findLastIndex(group => group[0].at <= from);
  if (start < 0 || from - groups[start][0].at > 2000) return 'Missing aligned baseline at or within 2 s before window start';
  const finish = groups.findIndex(group => group.at(-1)!.at >= to);
  if (finish <= start || groups[finish].at(-1)!.at - to > 2000) return 'Missing aligned end row at or within 2 s after window end';

  const ticks = groups.slice(start, finish + 1);
  const failure = `Misaligned pool samples (${poolLabels.join(', ')})`;
  for (const [i, rows] of ticks.entries()) {
    const span = rows.at(-1)!.at - rows[0].at;
    if (span > alignmentToleranceMs) {
      return `${failure}: tick ${i + 1} spans ${span} ms (maximum ${alignmentToleranceMs} ms)`;
    }
    if (rows.length !== poolLabels.length || new Set(rows.map(row => row.pool)).size !== poolLabels.length) {
      return `${failure}: tick ${i + 1} does not have exactly one sample per pool (${rows.map(row => row.pool).join(', ')})`;
    }
  }
  return ticks;
}

export function splitPoolEvidence(samples: PoolSample[], from: number, to: number): PoolEvidence {
  if (new Set(samples.map(row => row.fields.version)).size > 1) return rejectedPoolEvidence('Mixed pool_stats versions');
  const byPool = poolLabels.map(pool => ({ pool, rows: samples.filter(row => row.pool === pool) }));
  const missing = byPool.filter(({ rows }) => !rows.length);
  if (missing.length) return rejectedPoolEvidence(`${missing.map(({ pool }) => pool).join(', ')}: Missing pool_stats lines`);
  for (const { pool, rows } of byPool) {
    const reason = poolSequenceReason(rows);
    if (reason) return rejectedPoolEvidence(`${pool}: ${reason}`);
  }
  const ticks = alignedWindow(samples, from, to);
  if (typeof ticks === 'string') return rejectedPoolEvidence(ticks);
  const core = ticks.filter(tick => tick[0].at <= to && tick.at(-1)!.at >= from);
  const streams: ValidatedPoolWindow[] = [];
  for (const pool of poolLabels) {
    const rows = ticks.map(tick => tick.find(row => row.pool === pool)!);
    const raw = core.map(tick => tick.find(row => row.pool === pool)!);
    const stream = validatePoolWindow(rows, raw, { requireAcquisitions: false, validateHistograms: true });
    if (!('delta' in stream)) return rejectedPoolEvidence(`${pool}: ${stream.result.reasons[0]}`);
    streams.push(stream);
  }
  const active = core.map(tick => tick.reduce((sum, row) => sum + Number(row.fields.in_use), 0));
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
