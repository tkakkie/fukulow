import type { Body, ProbeArm } from './config.ts';

export const p2Label = 'DIAGNOSTIC / NOT EVIDENCE';
const armOrder = ['B', 'S', 'R', 'R', 'S', 'S', 'R', 'R', 'S', 'B'] as const;
export const p2Order = armOrder.map((arm, i) => ({
  arm, body: 'short' as const, id: `short-${String(i + 1).padStart(2, '0')}-${arm}`,
}));

export type WindowSpec = { arm: ProbeArm; body: Body; id: string; withoutMaintenance?: boolean };
type WindowResult = { arm: ProbeArm; termHex?: string[] | null; windowId?: string;
  appPhasesMs: { commit?: { p95: number | null } } };

export async function runWindows<T>(order: readonly WindowSpec[],
  run: (window: WindowSpec) => Promise<T>, completed: (window: WindowSpec, result: T) => void) {
  for (const window of order) completed(window, await run(window));
}

export function requireRepeatTerms(reference: readonly string[] | undefined, window: WindowResult) {
  if (window.arm === 'B') return reference;
  const terms = window.termHex;
  if (!terms?.length || (reference && (terms.length !== reference.length || terms.some((term, i) => term !== reference[i]))))
    throw new Error('Committed P2 term sets differ byte-for-byte between windows');
  return reference ?? terms;
}

export function p2Reading(windows: readonly WindowResult[]) {
  if (windows.length !== p2Order.length || p2Order.some(({ id, arm }, i) => windows[i].arm !== arm || windows[i].windowId !== id))
    throw new Error('Missing or out-of-order P2 repeat window summaries');
  const ms = windows.map(window => {
    const p95 = window.appPhasesMs.commit?.p95;
    if (p95 == null || !Number.isFinite(p95) || p95 < 0) throw new Error('Missing P2 app COMMIT p95');
    return p95;
  });
  const pairs = [1, 3, 5, 7].map(first => {
    const s = windows[first].arm === 'S' ? first : first + 1;
    const r = s === first ? first + 1 : first;
    return { sWindow: p2Order[s].id, rWindow: p2Order[r].id, sCommitP95Ms: ms[s], rCommitP95Ms: ms[r],
      meetsRule: ms[r] >= 3 && ms[r] >= 2 * ms[s] };
  });
  const matchingPairs = pairs.filter(pair => pair.meetsRule).length;
  return { matchingPairs, pairs, reading: matchingPairs >= 3 ? 'reproduced' :
    matchingPairs <= 1 ? 'not reproduced' : 'inconclusive' } as const;
}
