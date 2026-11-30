import { readFileSync } from 'node:fs';
import { readCpuPolicy } from '../harness-core/cpu-policy.ts';
import { cpus796, halfSet, sets796 } from '../harness-core/frequency-layout.ts';
import { calibrate, timedCounters } from '../sql-probes/519-unread-counts/frequency-collector.ts';
import { counterWork, referenceRates, reportWork, setNames, validatePolicy } from '../sql-probes/519-unread-counts/frequency-evidence.ts';
import { reviewedFloorsUrl } from '../sql-probes/519-unread-counts/frequency-approval.ts';
import { below, medianRatio, restore, store } from '../sql-probes/519-unread-counts/frequency-ratios.ts';
import type { Floors } from '../sql-probes/519-unread-counts/frequency-judge.ts';

export async function frequency(helper: string, session: string, signal: AbortSignal) {
  const calibration = await calibrate(helper, signal);
  const policy = readCpuPolicy(cpus796);
  validatePolicy(policy, calibration.identity);
  const references = referenceRates(calibration);
  const { floors } = JSON.parse(readFileSync(reviewedFloorsUrl, 'utf8')) as { floors: Floors };
  const minimums = { server: restore(floors.server), client: restore(floors.client) };

  return { calibration, policy, floors, async measure<T>(order: number, sample: () => Promise<T>) {
    // The shared helper's block number is limited to the #796 six-block
    // program. This run opens a fresh helper and evidence scope per attempt.
    const attemptSession = `${session}-${order}`;
    const series = await timedCounters(helper, attemptSession, 1, false, signal, sample);
    const { counters, measuredWindow } = series;
    const { work } = counterWork(counters, 1, measuredWindow.monoMs, attemptSession, calibration.identity, policy, references, false);
    const reasons: string[] = [];
    const sets = setNames.map(set => {
      const voters = work.filter(row => sets796[set].includes(row.cpu) && row.qualifies);
      const median = voters.length ? medianRatio(voters.map(row => row.busyHz!)) : null;
      if (voters.length < halfSet(sets796[set])) reasons.push(`#796 F4 ${set} has insufficient active CPU coverage`);
      if (median && below(median, minimums[set])) reasons.push(`#796 F7 ${set} median below reviewed floor`);
      return { set, cpus: voters.map(row => row.cpu), medianHz: median && store(median) };
    });
    return { output: series.output, evidence: { counters, measuredWindow, cpus: work.map(reportWork), sets, reasons } };
  } };
}
