import { comparison as limits, recording } from './residual-plan.ts';
import type { Phase, Tick } from './residual-signals.ts';
import type { checkpointPhases } from './residual-log.ts';
import type { Send } from './residual-traffic.ts';

export const causes = ['io', 'vacuum', 'checkpoint', 'queueing', 'cpu'] as const;
export type Cause = typeof causes[number];
type Exposure = true | false | null | Phase;
export type Bin = {age: number; issued: number; timeouts: number; awaitMs: number; ioPsi: number; queue: number;
  exposed: Record<Cause, Exposure>; signature: Record<Cause, boolean>};

function slowOnsets(sends: Send[], start: number, duration: number) {
  const seconds: {issued: number; slow: number}[] = Array.from({length: duration}, () => ({issued: 0, slow: 0}));
  for (const s of sends) {
    const second = seconds[Math.floor((s.issued - start) / recording.periodMs)];
    if (!second) continue;
    second.issued++;
    second.slow += Number(s.end - s.issued >= limits.slowMs);
  }
  const slow = seconds.map(row => row.issued > 0 && row.slow / row.issued >= limits.slowShare);
  return slow.flatMap((value, i) => value && !slow[i - 1] ? [start + i * recording.periodMs] : []);
}

function hasAdjacentTargets(ticks: Tick[]) {
  let consecutive = 0;
  for (const [i, tick] of ticks.entries()) {
    consecutive = ticks[i - 1]?.target === tick.target - recording.periodMs ? consecutive + 1 : 1;
    if (consecutive >= limits.minSamplesPerBin) return true;
  }
  return false;
}

export function buildBins(sends: Send[], ticks: Tick[], start: number, checkpoints: ReturnType<typeof checkpointPhases>, duration: number) {
  const onsets = slowOnsets(sends, start, duration);
  const leads = (cause: 'io' | 'cpu') => ticks.filter((tick, i) =>
    tick[cause] && ticks[i - 1]?.target === tick.target - recording.periodMs && !ticks[i - 1][cause]).map(t => t.at);
  const ioLeads = leads('io'), cpuLeads = leads('cpu');
  const result: Bin[] = [];
  for (let age = 0; age < duration * 1000; age += limits.binMs) {
    const lo = start + age, hi = lo + limits.binMs;
    const measurements = ticks.filter(t => t.at >= lo && t.at < hi);
    const issued = sends.filter(s => s.issued >= lo && s.issued < hi);
    if (issued.length < limits.minIssuedPerBin || !hasAdjacentTargets(measurements)) continue;
    const timeouts = issued.filter(s => s.outcome === 'timeout');
    const blockerTimes = measurements.filter(t => t.queueing).map(t => t.pgAt);
    const overlaps = timeouts.filter(s => blockerTimes.some(at => s.issued <= at && at < s.end)).length;
    const starts = onsets.filter(at => at >= lo && at < hi);
    const leadsOnset = (times: number[]) => starts.some(at => times.some(signal => signal < at && signal >= at - limits.leadMs));
    const classify = (cause: 'io' | 'cpu' | 'queueing' | 'vacuum') => {
      const yes = measurements.filter(row => row[cause] === true).length;
      return yes >= limits.minSignalTicks ? true : measurements.every(row => row[cause] === false) ? false : null;
    };
    const phase = (['write', 'sync'] as const).find(p => measurements.filter(t => t.checkpoint === p).length >= limits.minSignalTicks &&
      !measurements.some(t => t.checkpoint !== false && t.checkpoint !== 'boundary' && t.checkpoint !== p));
    const hasCheckpoint = checkpoints.some(c => c.start < hi && c.end > lo) ||
      measurements.some(t => t.checkpoint !== false);
    const mean = (key: 'awaitMs' | 'ioPsi' | 'queue') => measurements.reduce((sum, t) => sum + t[key], 0) / measurements.length;
    const vacuum = classify('vacuum');
    result.push({age, issued: issued.length, timeouts: timeouts.length, awaitMs: mean('awaitMs'), ioPsi: mean('ioPsi'), queue: mean('queue'),
      exposed: {io: classify('io'), vacuum, cpu: classify('cpu'), queueing: classify('queueing'),
        checkpoint: phase ?? (hasCheckpoint ? null : false)},
      signature: {io: leadsOnset(ioLeads), cpu: leadsOnset(cpuLeads), vacuum: vacuum === true,
        checkpoint: phase !== undefined && starts.some(at => checkpoints.some(c =>
          at > c.start && at >= c[`${phase}Start`] && at + recording.periodMs <= Math.min(c[`${phase}End`], c.end))),
        queueing: timeouts.length > 0 && overlaps / timeouts.length >= limits.blockerOverlapShare}});
  }
  return result;
}
