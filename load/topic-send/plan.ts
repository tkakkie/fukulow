import type { Mode } from '../harness-core/stages.ts';

export const arms = ['M', 'TE', 'TN', 'R'] as const;
export type Arm = typeof arms[number];
export type Candidate = Exclude<Arm, 'M'>;
export const rates = { S1: 125, S2: 250 } as const;
export type Rate = keyof typeof rates;
export type Cell = { rate: Rate; round: number; arm: Arm; image: 'timed' | 'plain'; overhead?: true };
export const seconds = { warm: 30, quiesce: 15, rewarm: 10, window: 60, drain: 15, timeout: 10 };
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
