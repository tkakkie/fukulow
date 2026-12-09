import { setTimeout as delay } from 'node:timers/promises';
import { full } from './design.ts';

export const catchUpRate = 60;
const slotUs = 1_000_000 / full.rate;
const minGapUs = Math.ceil(1_000_000 / catchUpRate);
const windowUs = full.modelSeconds * 1_000_000;

export function plannedSlot(index: number, operations: number) {
  return Math.floor(index * (full.rate * full.modelSeconds) / operations);
}

const monotonicUs = () => Math.floor(performance.now() * 1000);

export type Dispatch = {plannedUs: number; actualUs: number};

export function scheduler(startUs: number, operations: number, signal: AbortSignal,
  now = monotonicUs, pause = (ms: number) => delay(ms, undefined, {signal})) {
  let previousUs = startUs - slotUs;
  return async (index: number, dispatch?: (slot: Dispatch) => void) => {
    const plannedUs = plannedSlot(index, operations) * slotUs;
    // When on plan the next slot is at least 20 ms away. While behind, the
    // planned time becomes the floor and the 60/s spacing controls recovery.
    const dueUs = Math.max(plannedUs, previousUs + minGapUs - startUs);
    for (;;) {
      signal.throwIfAborted();
      const actualUs = now() - startUs;
      if (actualUs >= windowUs) return;
      if (actualUs >= dueUs) {
        previousUs = startUs + actualUs;
        const slot = {plannedUs, actualUs};
        dispatch?.(slot);
        return slot;
      }
      await pause(Math.ceil((dueUs - actualUs) / 1000));
    }
  };
}

export function validDispatches(times: number[] | undefined, dispatched: number, planned: number) {
  if (!Array.isArray(times) || times.length !== dispatched || dispatched > planned) return false;
  return times.every((us, index) => Number.isSafeInteger(us) && us >= plannedSlot(index, planned) * slotUs &&
    us < windowUs && (index === 0 || us - times[index - 1] >= minGapUs));
}
