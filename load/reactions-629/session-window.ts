import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.ts';

const { recheckIntervalMs: interval, recheckTimeoutMs: timeout, recheckPollMs: poll } = config.replay.websocketSchedule;

export type SessionWindow = { observedAt: number; openAt: number; closeAt: number; calls: number };

// A count delta locates the finished Session query. The tick could have
// started up to one worker deadline earlier. Wait one deadline for the rest
// of that pass and close before the earliest possible next tick.
export async function nextSessionWindow(readCalls: () => number, signal?: AbortSignal,
  clock = { now: () => performance.now(), delay: (ms: number): Promise<void> => delay(ms, undefined, { signal }) }): Promise<SessionWindow> {
  const started = clock.now();
  let previousRead = started;
  const original = readCalls();
  while (clock.now() < started + interval + timeout) {
    await clock.delay(poll);
    const readAt = clock.now();
    const calls = readCalls();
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

export async function waitForSessionWindow(window: SessionWindow, signal?: AbortSignal) {
  while (performance.now() < window.openAt) {
    await delay(Math.ceil(window.openAt - performance.now()), undefined, { signal });
  }
  assertSessionWindow(window);
}

export function assertSessionWindow(window: SessionWindow, now = performance.now()) {
  if (now < window.openAt || now >= window.closeAt)
    throw new Error('WebSocket replay crossed its Session recheck window');
}
