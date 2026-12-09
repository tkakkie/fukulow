import { setImmediate as yieldLoop, setTimeout as delay } from 'node:timers/promises';

export async function waitUntil(target: number, signal: AbortSignal, origin = 0) {
  for (;;) {
    signal.throwIfAborted();
    const now = performance.now() - origin;
    const remaining = target - now;
    if (remaining <= 0) return now;
    // Node's millisecond timers can resolve before the monotonic deadline.
    if (remaining >= 1) await delay(Math.ceil(remaining), undefined, {signal});
    else await yieldLoop(undefined, {signal});
  }
}
