import { documents, type Plan } from './plans.ts';
import { requireAnalyzedPlan } from './c-plan-review.ts';

export function readSample(raw: string, expected: number, cell: string): [Plan] {
  const [rows, marker, ...extra] = documents(raw);
  if (!Array.isArray(rows) || rows.length !== 1 || extra.length ||
      (marker as { sample?: unknown } | undefined)?.sample !== expected) {
    throw new Error(`missing, partial or reordered sample ${expected} for ${cell}`);
  }
  const plan = requireAnalyzedPlan(rows[0], cell);
  const planning = (plan as Plan & { 'Planning Time'?: number })['Planning Time'];
  if (typeof planning !== 'number' || !Number.isFinite(planning) || planning < 0) {
    throw new Error(`missing or invalid planning time for ${cell}`);
  }
  return [plan];
}

export function requireReadSeries<T>(expected: string[], reads: T[], id: (cell: T) => string, samples: (cell: T) => unknown[], repetitions: number) {
  if (!Array.isArray(reads) || reads.length !== expected.length) throw new Error('missing or extra read cells');
  for (const [i, cell] of reads.entries()) {
    if (!cell || id(cell) !== expected[i]) throw new Error(`missing or reordered read cell ${expected[i]}`);
    const sample = samples(cell);
    if (!Array.isArray(sample) || sample.length !== repetitions ||
        [...sample].some(n => n === undefined || (typeof n === 'number' && (!Number.isFinite(n) || n < 0)))) {
      throw new Error(`missing or invalid bounded reads for ${expected[i]}`);
    }
  }
}
