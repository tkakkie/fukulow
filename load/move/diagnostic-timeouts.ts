import type { Window } from './diagnostic-evidence.ts';

const clientTimeoutMs = 10_000;

type AdmissionWait = { at: number; us: number; interrupted: boolean };

// The server samples admission waits and has no shared request ID with k6.
// Match each wait at most once to a timeout that occurred while it was in progress.
export function sendTimeoutState(input: { clientTimeouts: number | null; timeoutTimes: readonly number[];
  waits: readonly AdmissionWait[]; window?: Window; collectorFault: boolean; comparableClocks: boolean; clockAllowanceMs: number }) {
  const { clientTimeouts, window, collectorFault } = input;
  const inside = (at: number) => window !== undefined && at >= window.start && at <= window.end;
  const longWaits = input.waits.filter(wait => !wait.interrupted && wait.us > clientTimeoutMs * 1000 &&
    inside(wait.at) && inside(wait.at - wait.us / 1000)).sort((a, b) => (a.at - a.us / 1000) - (b.at - b.us / 1000));
  const timeouts = input.timeoutTimes.filter(inside).sort((a, b) => a - b);
  const matches: { timeoutAtMs: number; waitStartMs: number; waitEndMs: number }[] = [];
  if (input.comparableClocks && clientTimeouts === timeouts.length) {
    for (const wait of longWaits) {
      const start = wait.at - wait.us / 1000;
      const index = timeouts.findIndex(at => start <= at && at < wait.at && at - start <= clientTimeoutMs + input.clockAllowanceMs);
      if (index >= 0) {
        matches.push({ timeoutAtMs: timeouts[index], waitStartMs: start, waitEndMs: wait.at });
        timeouts.splice(index, 1);
      }
    }
  }
  const state = matches.length > 0 ? 'client timeout, server work continued'
    : collectorFault ? 'collector fault'
    : clientTimeouts === null ? 'unavailable'
    : clientTimeouts > 0 ? 'client timeout, server continuation unconfirmed' : 'no client timeout';
  return { state, clientTimeouts, longWaits: longWaits.length, matches, collectorFault };
}

export function channelUtilisation(offeredPerSecond: number, admittedWorkP50Us: number | null) {
  const permits = 1;
  const fraction = admittedWorkP50Us === null ? null : offeredPerSecond * (admittedWorkP50Us / 1_000_000) / permits;
  return { offeredPerSecond, admittedWorkP50Us, permits, fraction };
}
