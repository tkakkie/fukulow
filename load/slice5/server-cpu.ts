import { cpuDelta, type ProcStat } from '../harness-core/thermal.ts';

export function serverBusyPercent(before: ProcStat, after: ProcStat, cpus: number[]) {
  const fractions = cpus.map(cpu => {
    const delta = cpuDelta(before[cpu], after[cpu]);
    return delta ? 100 * Number(delta.busy) / Number(delta.total) : NaN;
  });
  return fractions.reduce((sum, percent) => sum + percent, 0) / fractions.length;
}
