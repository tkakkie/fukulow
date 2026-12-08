import { setTimeout as delay } from 'node:timers/promises';
import { commandBudget, observationFailure, type CommandBudget } from './bounded-exec.ts';
import { config } from './config.ts';
import type { HostSample, HostStability } from './host-profile.ts';
import { nextSessionWindow, waitForSessionWindow, type SessionWindow } from './session-window.ts';

type ObservationFailure = ReturnType<typeof observationFailure>;
export type HostEvidence = {
  before: HostSample[];
  quietWait: {
    startedAtMs: number; endedAtMs: number; durationMs: number;
    nonQuietSamples: number; boundHit: boolean; sessionWindowRealignments: number;
    failure?: ObservationFailure;
  };
  sessionWindow?: SessionWindow;
  timeOriginMs: number;
  after?: HostSample;
  afterFailure?: ObservationFailure;
  sessionWindowOverrun?: boolean;
};
export type RecordHostEvidence = (evidence: HostEvidence) => void;

type QuietWaitOptions = {
  signal?: AbortSignal;
  sessionRecheckCalls?: (budget: CommandBudget) => number | Promise<number>;
  failureMessage?: string;
};

const { settleMs, maxQuietWaitMs, quietSampleSpacingMs, quietSamples } = config.replay.stabilization;

export async function waitForQuietHost(host: HostStability, saveHost: RecordHostEvidence,
  { signal, sessionRecheckCalls, failureMessage = `${host.name} was outside the preregistered quiet window` }: QuietWaitOptions = {},
  clock = { now: () => performance.now(), delay: (ms: number): Promise<void> => delay(ms, undefined, { signal }) }) {
  const startedAt = clock.now();
  const deadline = startedAt + maxQuietWaitMs;
  const budget = { deadline, now: clock.now, signal };
  const before: HostSample[] = [];
  let boundHit = false;
  let failure: ObservationFailure | undefined;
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
  const observe = sessionRecheckCalls && (() => nextSessionWindow(async () => {
    check();
    const calls = await sessionRecheckCalls(budget);
    check();
    return calls;
  }, signal, boundedClock));
  const waitForSamples = async (latestSampleAt?: number) => {
    let consecutive = 0;
    while (latestSampleAt === undefined ? consecutive < quietSamples : nextSampleAt <= latestSampleAt) {
      while (clock.now() < nextSampleAt) await boundedClock.delay(Math.ceil(nextSampleAt - clock.now()));
      check();
      if (latestSampleAt !== undefined && clock.now() > latestSampleAt) break;
      const sampleStartedAt = clock.now();
      const sample = await host.capture(budget);
      before.push(sample);
      // Leave time for daemon activity from the checks to subside before the next Ubuntu scan.
      nextSampleAt = host.name === 'Ubuntu'
        ? Math.max(sampleStartedAt + quietSampleSpacingMs, clock.now() + config.replay.ubuntu.quietPostCheckSpacingMs)
        : clock.now() + quietSampleSpacingMs;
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
  } catch (error) {
    failure = observationFailure(error, signal, boundHit);
    boundHit = failure.kind === 'timeout';
    throw error;
  } finally {
    const endedAt = clock.now();
    const timeOriginMs = performance.timeOrigin;
    evidence = { before, sessionWindow, timeOriginMs, quietWait: {
      startedAtMs: timeOriginMs + startedAt, endedAtMs: timeOriginMs + endedAt, durationMs: endedAt - startedAt,
      nonQuietSamples: before.filter(sample => !sample.quiet).length, boundHit, sessionWindowRealignments,
      ...(failure && { failure }),
    } };
    saveHost(evidence);
  }
  return evidence;
}

export async function captureAfter(host: HostStability,
  save: (post: Pick<HostEvidence, 'after' | 'afterFailure'>) => void, signal?: AbortSignal, pending?: Promise<HostSample>) {
  let after: HostSample;
  try {
    if (!pending && host.name === 'Ubuntu') throw new Error('INVALID Ubuntu CPU interval: missing bracket closing scan');
    after = await (pending ?? host.capture(commandBudget(signal)));
  } catch (error) {
    save({ afterFailure: observationFailure(error, signal) });
    throw error;
  }
  save({ after });
  return after;
}

export function beginCapture(host: HostStability, evidence: HostEvidence | undefined, signal?: AbortSignal) {
  if (host.name === 'Ubuntu') host.captureStart(commandBudget(signal), evidence?.before.at(-1));
}

// Linux closes the CPU interval before log reads or serialization.
export function beginEndCapture(host: HostStability, startedAt: number, signal?: AbortSignal, split?: boolean) {
  if (host.name !== 'Ubuntu') return;
  const observation = host.captureEnd(commandBudget(signal), startedAt, split);
  void observation.catch(() => {});
  return observation;
}
