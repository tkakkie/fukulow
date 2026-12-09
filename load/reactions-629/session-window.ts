import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.ts';

const { recheckIntervalMs: interval, recheckTimeoutMs: timeout, recheckPollMs: poll } = config.replay.websocketSchedule;

export type SessionWindow = { observedAt: number; openAt: number; closeAt: number; calls: number };

const sessionClock = (signal?: AbortSignal) => ({
  now: () => performance.now(),
  delay: (ms: number): Promise<void> => delay(ms, undefined, { signal }),
});

// A count delta locates the finished Session query. The tick could have
// started up to one worker deadline earlier. Wait one deadline for the rest
// of that pass and close before the earliest possible next tick.
export async function nextSessionWindow(readCalls: () => number | Promise<number>, signal?: AbortSignal,
  clock = sessionClock(signal)): Promise<SessionWindow> {
  const started = clock.now();
  let previousRead = started;
  signal?.throwIfAborted();
  const original = await readCalls();
  signal?.throwIfAborted();
  while (clock.now() < started + interval + timeout) {
    signal?.throwIfAborted();
    await clock.delay(poll);
    signal?.throwIfAborted();
    const readAt = clock.now();
    const calls = await readCalls();
    signal?.throwIfAborted();
    if (calls === original) {
      previousRead = readAt;
      continue;
    }
    if (calls !== original + 1) throw new Error('Cannot identify the next WebSocket Session recheck');
    const observedAt = clock.now();
    const openAt = observedAt + timeout;
    const closeAt = previousRead + interval - timeout;
    if (openAt >= closeAt) throw new Error('No usable window between WebSocket Session rechecks');
    return { observedAt, openAt, closeAt, calls };
  }
  throw new Error('Did not observe the next WebSocket Session recheck');
}

export async function waitForSessionWindow(window: SessionWindow, signal?: AbortSignal, clock = sessionClock(signal)) {
  while (clock.now() < window.openAt) {
    await clock.delay(Math.ceil(window.openAt - clock.now()));
  }
  signal?.throwIfAborted();
  assertSessionWindow(window, clock.now());
}

export function assertSessionWindow(window: SessionWindow, now = performance.now()) {
  if (now < window.openAt || now >= window.closeAt)
    throw new Error('WebSocket replay crossed its Session recheck window');
}
