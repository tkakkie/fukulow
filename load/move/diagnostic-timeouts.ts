import type { Window } from './diagnostic-evidence.ts';

const clientTimeoutMs = 10_000;

type AdmissionWait = { at: number; us: number; interrupted: boolean; diagnosticId?: string };

export function sendTimeoutState(input: { clientTimeouts: number | null; timeouts: readonly { id: string; at: number }[];
  waits: readonly AdmissionWait[]; window?: Window; collectorFault: boolean; comparableClocks: boolean; clockAllowanceMs: number }) {
  const { clientTimeouts, window, collectorFault } = input;
  const inside = (at: number) => window !== undefined && at >= window.start && at <= window.end;
  const longWaits = input.waits.filter(wait => !wait.interrupted && wait.us > clientTimeoutMs * 1000 &&
    inside(wait.at) && inside(wait.at - wait.us / 1000)).sort((a, b) => (a.at - a.us / 1000) - (b.at - b.us / 1000));
  const timeouts = input.timeouts.filter(timeout => inside(timeout.at));
  const byId = new Map(timeouts.map(timeout => [timeout.id, timeout.at]));
  const matches: { id: string; timeoutAtMs: number; waitStartMs: number; waitEndMs: number }[] = [];
  if (input.comparableClocks && clientTimeouts === timeouts.length) {
    for (const wait of longWaits) {
      const start = wait.at - wait.us / 1000;
      const id = wait.diagnosticId;
      const at = id === undefined ? undefined : byId.get(id);
      if (id !== undefined && at !== undefined && start <= at && at < wait.at && at - start <= clientTimeoutMs + input.clockAllowanceMs) {
        matches.push({ id, timeoutAtMs: at, waitStartMs: start, waitEndMs: wait.at });
        byId.delete(id);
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
