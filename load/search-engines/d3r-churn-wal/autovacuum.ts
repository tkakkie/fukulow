import { tables, type Sample } from './sampling.ts';

type Interval = [start: number, end: number];

function unionMs(intervals: Interval[]) {
  let end = -Infinity;
  let duration = 0;
  for (const [start, stop] of intervals.sort((a, b) => a[0] - b[0])) {
    duration += Math.max(0, stop - Math.max(start, end));
    end = Math.max(end, stop);
  }
  return duration;
}

export function autovacuumOverlap(samples: Sample[], before: Sample, after: Sample) {
  const start = Date.parse(before.at);
  const end = Date.parse(after.at);
  return tables.map(table => {
    const initial = before.tables[table];
    const final = after.tables[table];
    const completions = final.autovacuum_count - initial.autovacuum_count;
    const completedWorkMs = final.total_autovacuum_time - initial.total_autovacuum_time;
    const intervals: Interval[] = [];
    const clip = (from: number, to: number) => intervals.push([Math.max(start, from), Math.min(end, to)]);
    let unknownDuration = before.dbStatsReset !== after.dbStatsReset;
    for (const [index, sample] of samples.entries()) {
      for (const row of sample.vacuum) {
        if (row.backend_type === 'autovacuum worker' && row.schemaname === 'public' && row.relname === table) {
          const observedAt = Date.parse(sample.at);
          clip(row.query_start ? Date.parse(row.query_start) : observedAt, observedAt);
        }
      }
      if (index === 0) continue;
      const previous = samples[index - 1].tables[table];
      const now = sample.tables[table];
      const count = now.autovacuum_count - previous.autovacuum_count;
      if (count === 0) continue;
      const finished = Date.parse(now.last_autovacuum ?? '');
      const duration = now.total_autovacuum_time - previous.total_autovacuum_time;
      if (count === 1 && Number.isFinite(finished) && duration >= 0) clip(finished - duration, finished);
      else unknownDuration = true;
    }
    const overlap = intervals.length > 0 || completions > 0;
    return {table: `public.${table}`, overlap: overlap ? true : unknownDuration ? null : false,
      estimatedOverlapMs: unknownDuration ? null : unionMs(intervals),
      observedOverlapMs: unionMs(intervals), completions: unknownDuration ? null : completions,
      completedWorkMs: unknownDuration ? null : completedWorkMs};
  });
}
