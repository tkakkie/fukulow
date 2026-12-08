import { parseAppLog, waitFields } from '../pool-before-after-diagnostic-logs.ts';

export type PoolCut = {pool: string; at: number; sequence: number; elapsedMs: number; active: number; peak: number | null;
  timeouts: number; wait: number[]};
const names = ['general', 'send_preflight', 'send_admitted'];
const intervalMs = 1000;
const valid = (value: number) => Number.isSafeInteger(value) && value >= 0;

export function poolCuts(log: string): PoolCut[] {
  return log.split('\n').flatMap(line => {
    const row = parseAppLog(line, 'A');
    if (row?.event !== 'pool_stats') return [];
    const f = row.fields;
    const [at, sequence, elapsedMs, active, timeouts, ...wait] =
      ['sample_started_unix_ms', 'sample_sequence', 'sample_elapsed_ms', 'in_use', 'acquire_timeout', ...waitFields].map(key =>
        typeof f[key] === 'number' ? f[key] as number : NaN);
    if (f.interval_ms !== intervalMs || ![at, sequence, elapsedMs, active, timeouts, ...wait].every(valid) ||
        elapsedMs === 0 ||
        wait.some((edge, i) => i > 0 && edge < wait[i - 1])) return [];
    const peak = f.peak_counts_valid && typeof f.checkout_in_use_peak === 'number' && valid(f.checkout_in_use_peak) ?
      Math.max(f.checkout_in_use_peak, active) : null;
    return [{pool: String(f.pool), at, sequence, elapsedMs, active, peak, timeouts, wait}];
  });
}

export function enclosingCuts(rows: readonly PoolCut[], from: number, to: number) {
  return names.map(pool => {
    const cuts = rows.filter(row => row.pool === pool).sort((a, b) => a.at - b.at);
    const first = cuts.findLastIndex(cut => cut.at <= from);
    const last = cuts.findIndex(cut => cut.at >= to);
    if (first < 0 || last <= first) return [];
    const window = cuts.slice(first, last + 1);
    if (window.some((cut, i) => {
      if (i === 0) return false;
      const previous = window[i - 1];
      const gap = cut.at - previous.at;
      // A skipped timer tick can leave consecutive sequence numbers. Reject gaps closer to two ticks than one.
      return cut.sequence !== previous.sequence + 1 || gap <= 0 || gap >= 1.5 * intervalMs ||
        !(cut.elapsedMs > 0 && cut.elapsedMs < 1.5 * intervalMs) ||
        cut.timeouts < previous.timeouts || cut.wait.some((count, edge) => count < previous.wait[edge]);
    })) return [];
    return window;
  });
}

export function poolResources(rows: readonly PoolCut[], from: number, seconds: number) {
  const to = from + seconds * intervalMs;
  const windows = enclosingCuts(rows, from, to);
  if (windows.some(cuts => !cuts.length)) return {};
  const inside = windows.map(cuts => cuts.filter(cut => cut.at >= from && cut.at < to));
  if (inside.some(cuts => cuts.length < seconds)) return {};
  const active = Array.from({length: seconds}, (_, i) => inside.reduce((sum, cuts) => sum + cuts[i].active, 0));
  // The pool-specific peaks are asynchronous. Their sum bounds any simultaneous occupancy.
  const peak = windows.map(cuts => cuts.slice(1).map(cut => cut.peak));
  const activePeak = peak.every(values => values.every(value => value !== null)) ?
    peak.reduce((sum, values) => sum + Math.max(...values as number[]), 0) : undefined;
  return {active, activePeak, poolTimeouts: windows.reduce((sum, cuts) => sum + cuts.at(-1)!.timeouts - cuts[0].timeouts, 0)};
}

export function histogramDelta(windows: readonly PoolCut[][]) {
  if (windows.length !== names.length || windows.some(window => window.length < 2)) return undefined;
  const totals = waitFields.map((_, edge) => windows.reduce((sum, cuts) =>
    sum + cuts.at(-1)!.wait[edge] - cuts[0].wait[edge], 0));
  if (!totals.every(valid) || !totals.at(-1) ||
      totals.some((count, i) => i > 0 && count < totals[i - 1])) return undefined;
  return totals;
}
