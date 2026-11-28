// Plan v4.3: which (round, shape) triples may be measured once more after a clock-check failure.
import type { Window } from './c3-plan.ts';

export const clockFailure = 'Docker host wall-to-monotonic clock offset drift';
export const maxRetries = 2;
// Reasons the summary adds to a window whose metrics were never computed because the clock check threw.
const afterClock = new Set(['window metrics missing or malformed', 'late-backend evidence missing', 'statement evidence missing']);
const cascade = 'same-shape, same-round base is missing or INVALID';

type Checked = { window: Window; reasons: string[] };
const key = (window: Window) => `${window.round}|${window.shape}`;

function kind(row: Checked) {
  if (!row.reasons.length) return 'valid';
  // A non-base clock failure whose base also failed the clock check carries the cascade reason too.
  if (row.reasons[0] === clockFailure && row.reasons.slice(1).every(why => afterClock.has(why) || (row.window.arm !== 'base' && why === cascade))) return 'clock';
  if (row.window.arm !== 'base' && row.reasons.every(why => why === cascade)) return 'cascade';
  return 'other';
}

// `windows` are the scheduled windows with every summary reason applied. A triple qualifies when it holds at
// least one clock failure and its other windows are valid, clock failures, or (non-base) invalid only because
// the base is invalid; a base invalid for any other reason is itself 'other', so the triple does not qualify.
export function clockTriples(windows: Checked[]) {
  const triples = new Map<string, Checked[]>();
  for (const row of windows) triples.set(key(row.window), [...triples.get(key(row.window)) ?? [], row]);
  const retry: string[] = [];
  for (const [id, rows] of triples) {
    const kinds = rows.map(kind);
    if (!kinds.includes('clock') || kinds.includes('other')) continue;
    retry.push(id);
  }
  // Any other invalid window already makes the run INVALID, so nothing is retried.
  const other = windows.some(row => row.reasons.length && !retry.includes(key(row.window)));
  const tooMany = retry.length > maxRetries;
  return { retry: tooMany || other ? [] : retry, tooMany };
}

// Retry windows repeat the triple's arms in their scheduled order and positions, after the schedule.
export function retrySchedule(scheduled: readonly Window[], retry: readonly string[]): Window[] {
  return scheduled.filter(window => retry.includes(key(window)))
    .map((window, index) => ({ ...window, id: `${window.id}-retry`, index: scheduled.length + index + 1, retry: true }));
}

export const tripleKey = key;
