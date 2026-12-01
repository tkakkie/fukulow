import { median } from './judge.ts';
import type { Arm } from './plan.ts';
import type { Result } from './validity.ts';

export function attribution(results: Result[]) {
  const pairs: [Arm, Arm][] = [['TE', 'M'], ['TN', 'TE'], ['R', 'TE']];
  return (['S1', 'S2'] as const).flatMap(rate => pairs.map(([x, reference]) => {
    const rows = results.filter(r => r.cell.rate === rate && !r.cell.overhead && !r.reasons.length && r.sample && r.timing);
    const valid = rows.filter(r => r.cell.arm === x).flatMap(row => {
      const baseline = rows.find(r => r.cell.arm === reference && r.cell.round === row.cell.round);
      return baseline ? [{ row, baseline }] : [];
    });
    const delta = (metric: (r: Result) => number | null | undefined) => {
      const data = valid.map(({ row, baseline }) => [metric(row), metric(baseline)]);
      if (!data.length || data.some(values => values.some(value => value == null))) return null;
      const xMedian = median(data.map(values => values[0]!)), referenceMedian = median(data.map(values => values[1]!));
      return { x: xMedian, reference: referenceMedian, delta: xMedian - referenceMedian };
    };
    return { rate, x, reference, rounds: valid.map(pair => pair.row.cell.round),
      sendP95Ms: delta(r => r.sample?.send.p95),
      preAdmissionMeanMs: delta(r => r.timing?.pre_admission.meanMs),
      dmTopicCheckMeanMs: delta(r => r.timing?.reject_dm_topics_scoped.meanMs ?? 0),
      preparationWaitMeanMs: delta(r => r.timing?.preparation_wait.meanMs),
      searchTermsMeanMs: delta(r => r.timing?.search_terms.meanMs),
      slotP50Ms: delta(r => r.timing?.slot_hold.p50),
      slotPhasesMeanMs: Object.fromEntries(Object.keys(valid[0]?.row.timing ?? {})
        .filter(name => !['pre_admission', 'reject_dm_topics_scoped', 'admission_wait', 'slot_hold',
          'preparation_wait', 'search_terms'].includes(name))
        .map(name => [name, delta(r => r.timing?.[name]?.meanMs ?? 0)])),
    };
  }));
}
