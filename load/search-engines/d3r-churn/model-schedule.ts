import { setTimeout as delay } from 'node:timers/promises';
import { full } from './design.ts';

export const catchUpRate = 60;
const slotUs = 1_000_000 / full.rate;
const minGapUs = Math.ceil(1_000_000 / catchUpRate);
export const windowUs = full.modelSeconds * 1_000_000;
export const boundaryUs = windowUs - 5_000_000;

export function plannedSlot(index: number, operations: number) {
  return Math.floor(index * (full.rate * full.modelSeconds) / operations);
}

export const plannedTimeUs = (index: number, operations: number) => plannedSlot(index, operations) * slotUs;
const monotonicUs = () => Math.floor(performance.now() * 1000);

export type Dispatch = {plannedUs: number; actualUs: number};
export type DispatchCheck = {
  index: number; plannedUs: number; dueUs: number; examinedUs: number;
  decision: 'skipped' | 'dispatched' | 'waiting';
  reason: 'cutoff-reached' | 'slot-timer-resumed-at-or-after-cutoff' | 'due' | 'before-due';
  previousTimer: {fromCheckUs: number; delayMs: number} | null;
  delayMs: number | null;
};

export function scheduler(startUs: number, operations: number, signal: AbortSignal,
  now = monotonicUs, pause = (ms: number) => delay(ms, undefined, {signal}), trace?: (check: DispatchCheck) => void) {
  let previousUs = startUs - slotUs;
  return async (index: number, dispatch?: (slot: Dispatch) => void) => {
    const plannedUs = plannedTimeUs(index, operations);
    // When on plan the next slot is at least 20 ms away. While behind, the
    // planned time becomes the floor and the 60/s spacing controls recovery.
    const dueUs = Math.max(plannedUs, previousUs + minGapUs - startUs);
    let timerArmedFromUs = 0;
    let timerDelayMs = 0;
    for (;;) {
      signal.throwIfAborted();
      const actualUs = now() - startUs;
      const cutoff = actualUs >= windowUs;
      const ready = !cutoff && actualUs >= dueUs;
      const delayMs = cutoff || ready ? null : Math.ceil((dueUs - actualUs) / 1000);
      const slot = ready ? {plannedUs, actualUs} : undefined;
      if (slot) {
        previousUs = startUs + actualUs;
        dispatch?.(slot);
      }
      if (trace && (plannedUs >= boundaryUs || actualUs >= boundaryUs)) {
        const reason = cutoff ? (timerDelayMs ? 'slot-timer-resumed-at-or-after-cutoff' : 'cutoff-reached') :
          ready ? 'due' : 'before-due';
        trace({index, plannedUs, dueUs, examinedUs: actualUs, reason,
          decision: cutoff ? 'skipped' : ready ? 'dispatched' : 'waiting',
          previousTimer: timerDelayMs ? {fromCheckUs: timerArmedFromUs, delayMs: timerDelayMs} : null, delayMs});
      }
      if (cutoff) return;
      if (slot) return slot;
      timerArmedFromUs = actualUs;
      timerDelayMs = delayMs!;
      await pause(timerDelayMs);
    }
  };
}

export function validDispatches(times: number[] | undefined, dispatched: number, planned: number) {
  if (!Array.isArray(times) || times.length !== dispatched || dispatched > planned) return false;
  return times.every((us, index) => Number.isSafeInteger(us) && us >= plannedTimeUs(index, planned) &&
    us < windowUs && (index === 0 || us - times[index - 1] >= minGapUs));
}
