import { parseAppLog, waitFields } from '../pool-before-after-diagnostic-logs.ts';
import { poolCutToleranceMs } from './plan.ts';

export type PoolCut = {pool: string; at: number; sequence: number; elapsedMs: number; active: number; peak: number | null;
  timeouts: number; wait: number[]};
const names = ['general', 'send_preflight', 'send_admitted'];
const intervalMs = 1000;
const valid = (value: number) => Number.isSafeInteger(value) && value >= 0;
const cumulative = (wait: number[]) => Array.isArray(wait) && wait.length === waitFields.length &&
  Array.from(wait).every((count, i) => valid(count) && (i === 0 || count >= wait[i - 1]));
const difference = (first: PoolCut, last: PoolCut) => last.wait.map((count, edge) => count - first.wait[edge]);

export function poolCuts(log: string): PoolCut[] {
  return log.split('\n').flatMap(line => {
    const row = parseAppLog(line, 'A');
    if (row?.event !== 'pool_stats') return [];
    const f = row.fields;
    const [at, sequence, elapsedMs, active, timeouts, ...wait] =
      ['sample_started_unix_ms', 'sample_sequence', 'sample_elapsed_ms', 'in_use', 'acquire_timeout', ...waitFields].map(key =>
        typeof f[key] === 'number' ? f[key] as number : NaN);
    const peak = f.peak_counts_valid && typeof f.checkout_in_use_peak === 'number' && valid(f.checkout_in_use_peak) ?
      Math.max(f.checkout_in_use_peak, active) : null;
    // Keep malformed cuts in timestamp order so they cannot vanish at a window boundary.
    return [{pool: String(f.pool), at: valid(at) ? at : row.at, sequence,
      elapsedMs: valid(at) && f.interval_ms === intervalMs ? elapsedMs : NaN, active, peak, timeouts, wait}];
  });
}

export function enclosingCuts(rows: readonly PoolCut[], from: number, to: number) {
  return names.map(pool => {
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return [];
    const cuts = rows.filter(row => row?.pool === pool).sort((a, b) => a.at - b.at);
    const first = cuts.findLastIndex(cut => cut.at <= from);
    const last = cuts.findIndex(cut => cut.at >= to);
    if (first < 0 || last <= first || from - cuts[first].at > poolCutToleranceMs ||
        cuts[last].at - to > poolCutToleranceMs) return [];
    if (cuts[first - 1]?.at === cuts[first].at || cuts[last + 1]?.at === cuts[last].at) return [];
    const window = cuts.slice(first, last + 1);
    if (window.some((cut, i) => {
      if (![cut.at, cut.sequence, cut.active, cut.timeouts].every(valid) ||
          !valid(cut.elapsedMs) || cut.elapsedMs === 0 || !cumulative(cut.wait)) return true;
      if (i === 0) return false;
      const previous = window[i - 1];
      const gap = cut.at - previous.at;
      // A skipped timer tick can leave consecutive sequence numbers. Reject gaps closer to two ticks than one.
      return cut.sequence !== previous.sequence + 1 || gap <= 0 || gap >= 1.5 * intervalMs ||
        cut.elapsedMs >= 1.5 * intervalMs ||
        cut.timeouts < previous.timeouts || !cumulative(difference(previous, cut));
    })) return [];
    return window;
  });
}

export function poolResources(windows: readonly PoolCut[][]) {
  if (windows.length !== names.length || windows.some(cuts => cuts.length < 2)) return {};
  // At each cut, sum the latest occupancy reported by each pool. Apply same-time cuts together.
  const current = new Map(windows.map(([cut]) => [cut.pool, cut.active]));
  const total = () => [...current.values()].reduce((sum, count) => sum + count, 0);
  const active = [total()];
  const updates = windows.flatMap(cuts => cuts.slice(1)).sort((a, b) => a.at - b.at);
  for (const [i, cut] of updates.entries()) {
    current.set(cut.pool, cut.active);
    if (updates[i + 1]?.at !== cut.at) active.push(total());
  }
  // The pool-specific peaks are asynchronous. Their sum bounds any simultaneous occupancy.
  const peak = windows.map(cuts => cuts.slice(1).map(cut => cut.peak));
  const activePeak = peak.every(values => values.every(value => value !== null && valid(value))) ?
    peak.reduce((sum, values) => sum + Math.max(...values as number[]), 0) : undefined;
  return {active, activePeak, poolTimeouts: windows.reduce((sum, cuts) => sum + cuts.at(-1)!.timeouts - cuts[0].timeouts, 0)};
}

export function histogramDelta(windows: readonly PoolCut[][]) {
  if (windows.length !== names.length || windows.some(window => window.length < 2)) return undefined;
  const deltas = windows.map(cuts => difference(cuts[0], cuts.at(-1)!));
  if (!deltas.every(cumulative)) return undefined;
  const totals = waitFields.map((_, edge) => deltas.reduce((sum, delta) => sum + delta[edge], 0));
  if (!cumulative(totals) || !totals.at(-1)) return undefined;
  return totals;
}
