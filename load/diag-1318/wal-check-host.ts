import assert from 'node:assert/strict';
import { loadavg } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { maxLoad15 } from '../launcher/launcher.ts';

export const idleWaitMs = 20 * 60_000;
const pollMs = 5_000;

export type IdleWait = {waitedMs: number; polls: number; load15: number | null; settled: boolean};

export async function waitForWalIdle(checkHost: () => void, signal: AbortSignal, budgetMs: number,
  record: (result: IdleWait) => void,
  {readLoad = () => loadavg()[2], now = () => performance.now(),
    pause = (ms: number, signal: AbortSignal) => sleep(ms, undefined, {signal})} = {}) {
  const start = now();
  let polls = 0, load15: number | null = null, settled = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      polls++;
      checkHost();
      load15 = readLoad();
      assert.ok(Number.isFinite(load15) && load15 >= 0, 'unreadable host load average');
      if (load15 < maxLoad15) {
        settled = true;
        return;
      }
      const remaining = budgetMs - (now() - start);
      assert.ok(remaining > 0, 'host load average did not settle below launcher limit within 20 minutes');
      await pause(Math.min(pollMs, remaining), signal);
    }
  } finally {
    record({waitedMs: now() - start, polls, load15, settled});
  }
}
