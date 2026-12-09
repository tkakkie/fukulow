import type { Window } from './diagnostic-evidence.ts';
import type { ClientOutcome } from './diagnostic-requests.ts';

const phaseMs = 15_000, edgeMs = 5000;
const enabled = [true, false, false, true];

export function samplerWindows(start: number, move: boolean) {
  // Reverse the order for Move to reduce first/last-period bias across the two arms.
  return enabled.map((on, i) => ({ start: start + i * phaseMs, end: start + (i + 1) * phaseMs,
    on: move ? !on : on }));
}

export function overheadWindows(windows: ReturnType<typeof samplerWindows>, offered: Window, outcomes: readonly ClientOutcome[]) {
  return windows.map(({ start, end, on }) => {
    const from = Math.max(offered.start + edgeMs, start + edgeMs);
    const to = Math.min(offered.end - edgeMs, end - edgeMs);
    const seconds = Math.max(0, to - from) / 1000;
    const accepted = outcomes.filter(r => r.scenario === 'send' && r.status === 201 && r.at >= from && r.at < to).length;
    return { on, start, end, interiorStart: from, interiorEnd: seconds > 0 ? to : null, seconds, accepted,
      acceptedPerSecond: seconds > 0 ? accepted / seconds : null };
  });
}

export function controlRates(windows: ReturnType<typeof overheadWindows>) {
  const rate = (on: boolean) => {
    const rows = windows.filter(row => row.on === on);
    const seconds = rows.reduce((sum, row) => sum + row.seconds, 0);
    return seconds > 0 ? rows.reduce((sum, row) => sum + row.accepted, 0) / seconds : null;
  };
  const on = rate(true), off = rate(false);
  return { on, off, relativeChangePercent: on !== null && off ? (on / off - 1) * 100 : null };
}
