import { arms, seconds, type Candidate, type Rate } from './plan.ts';
import { edgeBacklog, shortfall, validity, type Result, type Sample } from './validity.ts';

export type Judgment = {
  id: string; status: 'MET' | 'NOT MET' | 'NOT EVALUATED';
  reason?: string; ratio?: number; x?: number; m?: number; rounds: number[]; censored?: true; edgeBacklog?: number[];
};
type Metric = (sample: Sample) => number | null;
const sendP95: Metric = s => s.send.p95;
const acceptedPerSecond: Metric = s => s.send.accepted / seconds.window;
const slotP50: Metric = s => s.slotP50;
const s1 = [
  ['L1', sendP95, 1.10], ['L2', (s: Sample) => s.send.p99, 1.20],
  ['S1h', slotP50, 1.15], ['S1t', (s: Sample) => s.slotP95, 1.25],
  ['D1', (s: Sample) => s.dbCpuPerSend, 1.15],
  ['D2 Channel list', (s: Sample) => s.channels.p95, 1.10],
  ['D2 Topic readers', (s: Sample) => s.topics.p95, 1.10],
] as const;
const s2 = [['T2', acceptedPerSecond, 0.95], ['S2h', slotP50, 1.15]] as const;

export function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

function spreadFails(rows: Sample[], metric: Metric) {
  const values = rows.map(metric);
  if (values.some(v => v === null || !Number.isFinite(v) || v <= 0)) return true;
  const data = values as number[];
  return Math.max(...data) > Math.min(...data) * 1.10;
}

function valid(results: Result[], rate: Rate, arm: 'M' | Candidate) {
  return new Map(results.flatMap(row => row.cell.rate === rate && row.cell.arm === arm &&
    !row.cell.overhead && !row.reasons.length && row.sample ? [[row.cell.round, row.sample] as const] : []));
}

function compare(results: Result[], rate: Rate, arm: Candidate): Judgment[] {
  const m = valid(results, rate, 'M'), x = valid(results, rate, arm);
  const xRounds = [...x.keys()], paired = xRounds.filter(round => m.has(round));
  const spread = rate === 'S1' ? [sendP95] : [acceptedPerSecond, slotP50];
  const gate = m.size < 3 ? 'fewer than 3 valid M rounds'
    : spread.some(metric => spreadFails([...m.values()], metric)) ? 'M spread above 10% or missing baseline metric' : undefined;
  const skip = (id: string, rounds: number[], reason: string): Judgment => ({ id, status: 'NOT EVALUATED', reason, rounds });
  const t1Reason = gate ?? (x.size < 3 ? 'fewer than 3 valid X rounds' : undefined);
  const failing = [...x].filter(([, sample]) => shortfall(sample)).map(([round]) => round);
  const t1: Judgment = t1Reason ? skip('T1', xRounds, t1Reason) : {
    id: 'T1', status: failing.length ? 'NOT MET' : 'MET', rounds: xRounds,
    ...(failing.length && { reason: `shortfall in round(s) ${failing.join(', ')}` }),
  };
  // Rev 4 changes the S1 ratio population. S2 retains rev 2's valid-round medians.
  const ratios = (rate === 'S1' ? s1 : s2).map(([id, metric, limit]): Judgment => {
    const rounds = rate === 'S1' ? paired : xRounds;
    const note = {
      ...(rate === 'S1' && (id === 'L1' || id === 'L2') && t1.status === 'NOT MET' && { censored: true as const }),
      ...(id === 'D1' && { edgeBacklog: [...x].filter(([, sample]) => edgeBacklog(sample)).map(([round]) => round) }),
    };
    const reason = gate ?? (rounds.length < 3 ? `fewer than 3 ${rate === 'S1' ? 'paired valid' : 'valid X'} rounds` : undefined);
    if (reason) return { ...skip(id, rounds, reason), ...note };
    const numerator = rounds.map(round => metric(x.get(round)!));
    const denominator = (rate === 'S1' ? paired.map(round => m.get(round)!) : [...m.values()]).map(metric);
    if ([...numerator, ...denominator].some(v => v === null || !Number.isFinite(v)) || median(denominator as number[]) <= 0)
      return { ...skip(id, rounds, 'required metric unavailable'), ...note };
    const xMedian = median(numerator as number[]), mMedian = median(denominator as number[]);
    const ratio = xMedian / mMedian;
    const met = id === 'T2' ? xMedian >= mMedian * limit : xMedian <= mMedian * limit;
    return { id, status: met ? 'MET' : 'NOT MET', ratio, x: xMedian, m: mMedian, rounds, ...note };
  });
  return rate === 'S1' ? [t1, ...ratios] : ratios;
}

export function judgments(results: Result[]) {
  return (['S1', 'S2'] as const).flatMap(rate =>
    arms.slice(1).map(arm => ({ rate, arm: arm as Candidate, criteria: compare(results, rate, arm as Candidate) })));
}

export function rehearsal(results: Result[]) {
  const overhead = (image: 'plain' | 'timed') => results.filter(r => r.cell.overhead && r.cell.image === image &&
    !r.reasons.length && r.sample?.send.p95 != null).map(r => r.sample!.send.p95!);
  const plain = overhead('plain'), timed = overhead('timed');
  const ratio = plain.length === 2 && timed.length === 2 && median(plain) > 0 ? median(timed) / median(plain) : null;
  const baseline = results.find(r => !r.cell.overhead && r.cell.rate === 'S1' && r.cell.arm === 'M');
  return { plain, timed, ratio, ready: ratio !== null && median(timed) <= median(plain) * 1.05 && !!baseline && !baseline.reasons.length
    && results.every(r => !!r.sample && !r.reasons.length && !validity(r.cell, r.sample).length) };
}
