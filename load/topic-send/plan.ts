import type { Mode } from '../harness-core/stages.ts';

export const arms = ['M', 'TE', 'TN', 'R'] as const;
export type Arm = typeof arms[number];
export type Candidate = Exclude<Arm, 'M'>;
export const rates = { S1: 125, S2: 250 } as const;
export type Rate = keyof typeof rates;
export type Cell = { rate: Rate; round: number; arm: Arm; image: 'timed' | 'plain'; overhead?: true };
export const seconds = { warm: 30, quiesce: 15, rewarm: 10, window: 60, drain: 15, timeout: 10 };
// At S2 (250 sends/s), 50 ms shifts at most 12.5 sends per edge, or 25 of 15,000
// (0.17%) across both edges: one sixth of the 1% allowance on either side of
// 1.0 in the 0.99–1.01 slot-timing coverage band.
// It is 0.17% of the 60 s window across both edges for DB/WAL/CPU deltas and is
// well above normal Node timer and psql startup jitter.
export const boundaryToleranceMs = 50;
export const topicNames = Array.from({ length: 100 }, (_, i) => `t1007-${String(i).padStart(3, '0')}`);

export function schedule(mode: Mode): Cell[] {
  const cells = (['S1', 'S2'] as const).flatMap(rate =>
    Array.from({ length: mode === 'recorded' ? 4 : 1 }, (_, offset) => arms.map((_, i): Cell => ({
      rate, round: offset + 1, arm: arms[(i + offset) % arms.length], image: 'timed',
    }))).flat());
  if (mode !== 'rehearsal') return cells;
  return [...cells, ...[1, 2].flatMap(round => (['plain', 'timed'] as const).map((image): Cell =>
    ({ rate: 'S1', round, arm: 'M', image, overhead: true })))];
}

export function cellId(cell: Cell) {
  return cell.overhead ? `overhead-r${cell.round}-${cell.image}` : `${cell.rate}-r${cell.round}-${cell.arm}`;
}
