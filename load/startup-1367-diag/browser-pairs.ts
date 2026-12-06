import type { Attempt } from './browser-artifact.ts';
import type { Pair } from './browser-matrix.ts';
import type { Arm } from './plan.ts';

export type Visit = { row: string; round: number; warmup: boolean; arm: Arm; result: Attempt };
export type PairLog = { row: string; round: number; warmup: boolean; order: readonly Arm[]; attempted: Arm[]; reason: string | null };
export type PairState = { visits: Visit[]; pairs: PairLog[] };

export function newPairState(): PairState { return { visits: [], pairs: [] }; }

export async function visitPair(pair: Pair, state: PairState, signal: AbortSignal,
  navigate: (arm: Arm) => Promise<Attempt>, save: (visit: Visit) => void) {
  const log: PairLog = { row: pair.row.id, round: pair.round, warmup: pair.warmup, order: pair.order, attempted: [], reason: null };
  state.pairs.push(log);
  for (const arm of pair.order) {
    if (signal.aborted) {
      log.reason = 'deadline-or-signal';
      break;
    }
    let result: Attempt;
    log.attempted.push(arm);
    try {
      result = await navigate(arm);
    } catch {
      result = { reads: [], hops: [], failures: ['attempt-unconfirmed', 'stop-live-work'] };
    }
    const visit = { row: pair.row.id, round: pair.round, warmup: pair.warmup, arm, result };
    state.visits.push(visit);
    save(visit);
    if (result.failures.includes('stop-live-work')) {
      log.reason = 'teardown-unconfirmed';
      break;
    }
  }
  if (signal.aborted) log.reason ??= 'deadline-or-signal';
  return log;
}

export function missingPairs(schedule: Pair[], pairs: PairLog[], stopReason: string) {
  const byPair = new Map(pairs.map(pair => [`${pair.row}:${pair.round}`, pair]));
  return schedule.flatMap(pair => {
    const log = byPair.get(`${pair.row.id}:${pair.round}`);
    const missing = pair.order.filter(arm => !log?.attempted.includes(arm));
    return missing.length ? [{ row: pair.row.id, round: pair.round, warmup: pair.warmup, missing,
      state: log?.attempted.length ? 'incomplete' : 'unstarted', reason: log?.reason ?? stopReason }] : [];
  });
}
