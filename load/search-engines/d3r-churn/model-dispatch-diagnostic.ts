import { join } from 'node:path';
import { writeDiagnostic } from './diagnostic-artifact.ts';
import { boundaryUs, plannedTimeUs, windowUs, type DispatchCheck } from './model-schedule.ts';
import type { ModelKind } from './model-timing.ts';

export type DispatchStopReason = 'plan-exhausted' | 'cutoff' | 'aborted' | 'dispatch-error';
type Stop = {firstUndispatched: number; atUs: number; reason: DispatchStopReason};
export function modelDispatchDiagnostic(targets: readonly {kind: ModelKind}[], startUs: number) {
  const checks: (Omit<DispatchCheck, 'reason'> & {
    reason: DispatchCheck['reason'] | 'session-wait-resumed-at-or-after-cutoff';
  })[] = [];
  const sessionWaits: {index: number; plannedUs: number; fromUs: number; resumedUs: number;
    reason: 'no-free-session'}[] = [];
  let cutoff: DispatchCheck | undefined;
  let stop: Stop | undefined;
  let windowTimer: {armedUs: number; delayMs: number; resumedUs: number; outcome: 'fired' | 'aborted'} | null = null;

  return {
    now: () => Math.floor(performance.now() * 1000) - startUs,
    check(point: DispatchCheck) {
      if (point.decision === 'skipped') cutoff = point;
      const wait = sessionWaits.at(-1);
      checks.push(point.reason === 'cutoff-reached' && wait?.index === point.index && wait.resumedUs >= windowUs
        ? {...point, reason: 'session-wait-resumed-at-or-after-cutoff'} : point);
    },
    sessionWait(index: number, fromUs: number, resumedUs: number) {
      const plannedUs = plannedTimeUs(index, targets.length);
      if (plannedUs >= boundaryUs || resumedUs >= boundaryUs) {
        sessionWaits.push({index, plannedUs, fromUs, resumedUs, reason: 'no-free-session'});
      }
    },
    stop(firstUndispatched: number, atUs: number, reason: DispatchStopReason) {
      stop = {firstUndispatched, atUs: cutoff?.examinedUs ?? atUs, reason};
    },
    windowTimer(value: NonNullable<typeof windowTimer>) { windowTimer = value; },
    artifact() {
      const remainingSlots = [];
      if (stop) {
        const examined = new Map(checks.map(point => [point.index, point]));
        for (let index = stop.firstUndispatched; index < targets.length; index++) {
          const plannedUs = plannedTimeUs(index, targets.length);
          const last = examined.get(index);
          if (plannedUs < boundaryUs || last?.decision === 'skipped') continue;
          remainingSlots.push({index, kind: targets[index].kind, plannedUs, examinedUs: last?.examinedUs ?? null,
            decision: 'skipped', reason: last ? `dispatcher-stopped-while-waiting-${stop.reason}` :
              `dispatcher-stopped-${stop.reason}`});
        }
      }
      return {originMonoUs: startUs, cutoffUs: windowUs, traceFromUs: boundaryUs, planned: targets.length,
        checks: checks.map(point => ({...point, kind: targets[point.index].kind})),
        sessionWaits, stop, remainingSlots, windowTimer};
    },
  };
}

export function saveModelDispatch(dir: string, trace: ReturnType<typeof modelDispatchDiagnostic>) {
  return writeDiagnostic(join(dir, 'w2-model-dispatch.json'), () => JSON.stringify(trace.artifact()) + '\n');
}
