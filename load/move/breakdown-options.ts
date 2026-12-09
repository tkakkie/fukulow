import type { breakdownArm } from './breakdown-summary.ts';
import { sqlTimerNames, type TimingName } from './breakdown-timing-records.ts';

type Arm = ReturnType<typeof breakdownArm>;

export function speedUpOptions(arm: Arm) {
  const mean = arm.timing?.valid ? arm.timing.phaseMs.channel_hold.mean : null;
  const find = (...names: TimingName[]) => {
    const times = names.map(name => arm.timing?.phaseMs[name].mean ?? null);
    return mean === null || times.some(ms => ms === null) ? null : times.reduce<number>((sum, ms) => sum + (ms ?? 0), 0);
  };
  const commit = find('commit');
  const groupSize = 8;
  const budget = arm.capacity.targetMs * groupSize;
  const shared = find('sequence', 'message_insert', 'search_insert', 'mention_insert', 'mention_lookup', 'commit');
  const totalSql = find(...sqlTimerNames);
  const requiredSqlReduction = mean !== null && totalSql && totalSql > 0
    ? Math.round(100 * Math.max(0, mean - arm.capacity.targetMs) / totalSql) + '%'
    : 'unavailable';
  const sharedSaving = (ms: number | null) => ms === null ? null : ms * (1 - 1 / groupSize);
  const options: [string, number | null, string][] = [
    ['Skip the empty Mention insert and lookup', find('mention_insert', 'mention_lookup'),
      'Both measured round trips are avoidable for this empty-target workload.'],
    ['Fuse admission checks', find('visibility', 'history_generation', 'existing_key', 'dm_check', 'channel_lock', 'member_lock', 'grant_lock'),
      'Ceiling is the combined time of these checks. Fusion still executes checks and needs to preserve lock order and snapshot boundaries.'],
    ['Prepare before taking the Channel permit', find('preparation'),
      'Ceiling includes time waiting for the blocking worker and resuming. Keep ticket order and bound retained preparation.'],
    ['Pipeline transaction setup before the ordering gate', find('writer_checkout', 'begin', 'organization_context'),
      'Ceiling assumes all three intervals can overlap other work. Connection occupancy, RLS and transaction lifetime constrain that.'],
    ['Cheaper synchronous Search term writes', find('search_insert'),
      'Ceiling is the entire Search term insert. Any savings must preserve atomic Search updates.'],
    ['Group COMMIT with one SQL sequence per Send', sharedSaving(commit),
      'Eight Sends share one COMMIT of the measured mean cost. SQL stays serialized in the model.'],
    ['Group COMMIT with set-based writes', sharedSaving(shared),
      `This model charges sequence, Message, Search terms, Mentions and COMMIT once per group at their current costs. The group has ${budget} ms at target. With other work held fixed, the required reduction in total SQL time is ${requiredSqlReduction}. Preserve contiguous ticket order, per-Send authorisation and RLS, same-key receipts, durable acknowledgement and Move boundaries.`],
  ];
  return options.map(([option, ceilingMs, interpretation]) => {
    const remainingMs = mean === null || ceilingMs === null ? null : mean - ceilingMs;
    return { option, ceilingMs, remainingMs, modelledPerSecond: remainingMs && remainingMs > 0 ? 1000 / remainingMs : null,
      interpretation };
  });
}
