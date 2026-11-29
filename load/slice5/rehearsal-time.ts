import { partA, partB, partC, rounds } from './config.ts';

export type RehearsalStackTimes = Partial<Record<'A' | 'B' | 'C' | 'D', number[]>>;

export function projectedSessionMinutes(parts: readonly (keyof RehearsalStackTimes)[], stackOverheadMs: RehearsalStackTimes) {
  const schedule = {
    A: { cells: partA.cells.length, loadSeconds: partA.rates.length * (partA.seconds + partA.drainSeconds) },
    B: { cells: partB.cells.length, loadSeconds: partB.warmupSeconds + partB.seconds + 11 },
    C: { cells: partC.cells.length, loadSeconds: 60 },
    D: { cells: 1, loadSeconds: 0 },
  };
  let totalMs = 0;
  for (const part of parts) {
    const samples = stackOverheadMs[part];
    if (samples?.length !== 2) return null;
    const { cells, loadSeconds } = schedule[part];
    const stacks = cells * rounds.reduce((arms, round) => arms + round.length, 0);
    // Mean observed per-stack overhead × full stack count + registered load duration × full stack count.
    // D has no fixed duration, so its overhead sample covers the entire full-cell run.
    totalMs += stacks * ((samples[0] + samples[1]) / 2 + loadSeconds * 1000);
  }
  return totalMs / 60_000;
}
