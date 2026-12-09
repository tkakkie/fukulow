import type { breakdownArm } from './breakdown-summary.ts';

type Arm = ReturnType<typeof breakdownArm>;

export function timerOverhead(arms: Arm[]) {
  return ['D-100-r1-baseline', 'D-100-r1-move'].map(step => {
    const stock = arms.find(arm => arm.step === step && arm.timers === 'stock');
    const timed = arms.find(arm => arm.step === step && arm.timers === 'timed');
    const paired = !!stock && !!timed && !stock.captureProblems.length && !timed.captureProblems.length;
    const stockPerSecond = stock?.capacity.perSecond ?? null;
    const timedPerSecond = timed?.capacity.perSecond ?? null;
    const difference = (timedValue?: number | null, stockValue?: number | null) =>
      paired && timedValue != null && stockValue != null ? timedValue - stockValue : null;
    return { step, paired, stockPerSecond, timedPerSecond,
      relativeChangePercent: paired && stockPerSecond && timedPerSecond !== null ? 100 * (timedPerSecond / stockPerSecond - 1) : null,
      effectiveMsPerAcceptedDelta: difference(timed?.capacity.perAcceptedMs, stock?.capacity.perAcceptedMs),
      p95HttpMsDelta: difference(timed?.clientHttpMs.p95, stock?.clientHttpMs.p95),
      appCoresDelta: difference(timed?.cpu?.app?.meanCores, stock?.cpu?.app?.meanCores),
      postgresCoresDelta: difference(timed?.cpu?.postgres?.meanCores, stock?.cpu?.postgres?.meanCores),
    };
  });
}
