import type { DbSample, Window } from './diagnostic-evidence.ts';
import { dbSampleIntervalMs } from './diagnostic-evidence.ts';
import type { samplerWindows } from './breakdown-control.ts';
import type { lockLog } from './breakdown-pg.ts';

export function sampledWaits(samples: readonly DbSample[], offered: Window, schedule: ReturnType<typeof samplerWindows>) {
  const rows = new Map<string, { queryId: string | null; commit: boolean; type: string; event: string;
    observations: number; estimatedBackendMs: number }>();
  let coveredMs = 0;
  for (const [i, sample] of samples.entries()) {
    const window = schedule.find(w => w.on && sample.at >= w.start && sample.at < w.end);
    if (!window || sample.at < offered.start || sample.at >= offered.end) continue;
    const next = samples[i + 1]?.at ?? sample.at;
    const weight = next > sample.at && next - sample.at <= 2 * dbSampleIntervalMs
      ? Math.min(next, offered.end, window.end) - sample.at : 0;
    coveredMs += weight;
    for (const row of sample.waits) {
      if (row.type === 'running') continue;
      const commit = row.commit === true;
      const key = JSON.stringify([row.queryId, commit, row.type, row.event]);
      const group = rows.get(key) ?? { queryId: row.queryId, commit, type: row.type, event: row.event, observations: 0, estimatedBackendMs: 0 };
      group.observations += row.count;
      group.estimatedBackendMs += row.count * weight;
      rows.set(key, group);
    }
  }
  return { coveredMs, rows: [...rows.values()].sort((a, b) => b.estimatedBackendMs - a.estimatedBackendMs) };
}

export function lockIntervals(log: ReturnType<typeof lockLog>, arm: Window) {
  if (!log.retained) return null;
  const intervals = log.events.filter(row => row.state === 'acquired')
    .map(row => ({ start: Math.max(arm.start, row.at - row.ms), end: row.at }))
    .sort((a, b) => a.start - b.start);
  let summedMs = 0, unionMs = 0, end = arm.start;
  for (const interval of intervals) {
    summedMs += interval.end - interval.start;
    unionMs += Math.max(0, interval.end - Math.max(end, interval.start));
    end = Math.max(end, interval.end);
  }
  return { acquired: intervals.length, stillWaiting: log.events.length - intervals.length, summedMs, unionMs,
    overlapMs: Math.max(0, summedMs - unionMs) };
}
