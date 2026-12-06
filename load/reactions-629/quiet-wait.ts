import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.ts';
import type { MacStability } from './mac-stability.ts';
import { nextSessionWindow, waitForSessionWindow, type SessionWindow } from './session-window.ts';

type MacSample = ReturnType<MacStability['capture']>;
export type HostEvidence = {
  before: MacSample[];
  quietWait: {
    startedAtMs: number; endedAtMs: number; durationMs: number;
    nonQuietSamples: number; boundHit: boolean; sessionWindowRealignments: number;
  };
  sessionWindow?: SessionWindow;
  timeOriginMs: number;
  after?: MacSample;
  sessionWindowOverrun?: boolean;
};
export type RecordHostEvidence = (evidence: HostEvidence) => void;

type QuietWaitOptions = {
  signal?: AbortSignal;
  sessionRecheckCalls?: () => number;
  failureMessage?: string;
};

const { settleMs, maxQuietWaitMs, quietSampleSpacingMs, quietSamples } = config.replay.stabilization;

export async function waitForQuietHost(host: MacStability, saveHost: RecordHostEvidence,
  { signal, sessionRecheckCalls, failureMessage = 'Mac was outside the preregistered quiet window' }: QuietWaitOptions = {},
  clock = { now: () => performance.now(), delay: (ms: number): Promise<void> => delay(ms, undefined, { signal }) }) {
  const startedAt = clock.now();
  const deadline = startedAt + maxQuietWaitMs;
  const before: MacSample[] = [];
  let boundHit = false;
  let sessionWindow: SessionWindow | undefined;
  let sessionWindowRealignments = 0;
  let nextSampleAt = startedAt;
  const check = () => {
    signal?.throwIfAborted();
    if (clock.now() >= deadline) {
      boundHit = true;
      throw new Error(failureMessage);
    }
  };
  const boundedClock = {
    now: clock.now,
    async delay(ms: number) {
      check();
      await clock.delay(Math.min(ms, Math.ceil(deadline - clock.now())));
      check();
    },
  };
  const observe = sessionRecheckCalls && (() => nextSessionWindow(() => {
    check();
    const calls = sessionRecheckCalls();
    check();
    return calls;
  }, signal, boundedClock));
  const waitForSamples = async (latestSampleAt?: number) => {
    let consecutive = 0;
    while (latestSampleAt === undefined ? consecutive < quietSamples : nextSampleAt <= latestSampleAt) {
      while (clock.now() < nextSampleAt) await boundedClock.delay(Math.ceil(nextSampleAt - clock.now()));
      check();
      if (latestSampleAt !== undefined && clock.now() > latestSampleAt) break;
      const sample = host.capture();
      before.push(sample);
      nextSampleAt = clock.now() + quietSampleSpacingMs;
      check();
      consecutive = sample.quiet ? consecutive + 1 : 0;
    }
    return consecutive >= quietSamples;
  };

  let evidence: HostEvidence;
  try {
    sessionWindow = await observe?.();
    await boundedClock.delay(settleMs);
    for (;;) {
      // Realignment skips settling, so keep sampling with one spacing interval left for the last capture.
      const latestSampleAt = sessionWindow && sessionWindowRealignments > 0
        ? sessionWindow.openAt - quietSampleSpacingMs : undefined;
      const qualified = await waitForSamples(latestSampleAt);
      if (!sessionWindow) break;
      // A timed block has no shorter reserved duration. Keep the full window
      // available by qualifying before it opens.
      if (qualified && clock.now() <= sessionWindow.openAt) {
        await waitForSessionWindow(sessionWindow, signal, boundedClock);
        check();
        break;
      }
      sessionWindowRealignments++;
      sessionWindow = await observe?.();
    }
  } finally {
    const endedAt = clock.now();
    const timeOriginMs = performance.timeOrigin;
    evidence = { before, sessionWindow, timeOriginMs, quietWait: {
      startedAtMs: timeOriginMs + startedAt, endedAtMs: timeOriginMs + endedAt, durationMs: endedAt - startedAt,
      nonQuietSamples: before.filter(sample => !sample.quiet).length, boundHit, sessionWindowRealignments,
    } };
    saveHost(evidence);
  }
  return evidence;
}
