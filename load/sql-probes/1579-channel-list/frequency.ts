import { halfSet, sets796 } from '../../harness-core/frequency-layout.ts';
import { setNames, type CpuWork } from '../519-unread-counts/frequency-evidence.ts';
import type { Floors } from '../519-unread-counts/frequency-judge.ts';
import { below, medianBounds, medianRatio, restore, store, type Ratio } from '../519-unread-counts/frequency-ratios.ts';

export function frequencyChecks(floors: Floors) {
  const minimums = { server: restore(floors.server), client: restore(floors.client) };
  const references = new Map<string, CpuWork[]>();
  let valid = true;

  return {
    check(label: string, work: CpuWork[]) {
      const concurrent = label !== 'sql-serial' && label !== 'http-serial';
      const reference = references.get(label);
      // The first base arm supplies a separate F5 cohort for each lane and concurrency level.
      if (concurrent && !reference) references.set(label, work);
      const reasons: string[] = [];
      const sets = setNames.map(set => {
        const cpus = sets796[set], minimum = halfSet(cpus);
        const qualifying = (rows: CpuWork[]) => rows.filter(row => cpus.includes(row.cpu) && row.qualifies);
        const voters = qualifying(work);
        const median = voters.length ? medianRatio(voters.map(row => row.busyHz!)) : null;
        if (median && below(median, minimums[set])) reasons.push(`#796 F7 ${set} median below reviewed floor`);
        if (concurrent && voters.length < minimum) reasons.push(`#796 F4 ${set} coverage ${voters.length}/${cpus.length}`);

        const cohort = reference ? qualifying(reference) : [];
        const common = cohort.flatMap(base => {
          const current = voters.find(row => row.cpu === base.cpu);
          if (!current) return [];
          const ratio: Ratio = [current.aperf * base.mperf, current.mperf * base.aperf];
          return [{ cpu: current.cpu, ratio }];
        });
        if (reference && common.length < minimum) reasons.push(`#796 F4 ${set} common coverage ${common.length}/${cpus.length}`);
        const f5 = common.length >= minimum ? medianBounds(common.map(row => row.ratio), cohort.length) : null;
        if (f5?.verdict === 'throttled') reasons.push(`#796 F5 throttled ${set}`);
        if (f5?.verdict === 'invalid') reasons.push(`#796 F5 ${set} median bounds straddle 19/20`);
        return { set, qualifying: voters.map(row => row.cpu), medianHz: median && store(median),
          cohort: cohort.map(row => row.cpu), common: common.map(row => row.cpu), f5 };
      });
      if (reasons.length) valid = false;
      return { sets, reasons };
    },
    valid: () => valid,
  };
}
