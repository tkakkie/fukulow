import type { Commit } from './database.ts';
import type { Trace } from './summary.ts';

function timestampMs(s: string | undefined) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(s ?? '');
  if (!m) throw new Error('Missing UTC timestamp in P2 send trace');
  const value = Date.parse(m[1] + 'Z') + Number('0.' + (m[2] ?? '0')) * 1000;
  if (!Number.isFinite(value)) throw new Error('Invalid UTC timestamp in P2 send trace');
  return value;
}

// The existing patches anchor phases to a request-local Instant. Align requests using the
// trace's emission time as an estimate of Channel slot release.
export function commitShape(commits: Commit[], traces: Trace[]) {
  const byKey = new Map(traces.map(trace => [trace.key, trace]));
  const bins = ['first', '<0 ms', '0–<4 ms', '4–<8 ms', '≥8 ms'] as const;
  const counts = () => ({ commits: 0, slow: 0 });
  const idleGap = bins.map(bin => ({ bin, ...counts() }));
  const queue = { queued: counts(), nonQueued: counts(), first: counts() };
  let previous: { endMs: number; releaseMs: number } | undefined;
  for (const { key } of commits) {
    const trace = byKey.get(key);
    const commit = trace?.phases.find(([phase]) => phase === 'commit');
    const hold = trace?.phases.find(([phase]) => phase === 'channel_slot_hold');
    const wait = trace?.phases.find(([phase]) => phase === 'channel_wait');
    if (!trace || !commit || !hold || !wait) throw new Error('Missing P2 COMMIT timeline phase');
    const releaseMs = timestampMs(trace.timestamp);
    const requestStartMs = releaseMs - (hold[1] + hold[2]) / 1e6;
    const startMs = requestStartMs + commit[1] / 1e6;
    const gap = previous === undefined ? undefined : startMs - previous.endMs;
    const idx = gap === undefined ? 0 : gap < 0 ? 1 : gap < 4 ? 2 : gap < 8 ? 3 : 4;
    const queued = previous === undefined ? 'first' :
      requestStartMs + wait[1] / 1e6 < previous.releaseMs ? 'queued' : 'nonQueued';
    for (const group of [idleGap[idx], queue[queued]]) {
      group.commits++;
      if (commit[2] >= 3e6) group.slow++;
    }
    previous = { endMs: startMs + commit[2] / 1e6, releaseMs };
  }
  const totalSlow = idleGap.reduce((sum, group) => sum + group.slow, 0);
  const rate = <T extends ReturnType<typeof counts>>(group: T) =>
    ({ ...group, slowShare: group.commits ? group.slow / group.commits : null, shareOfSlowCommits: totalSlow ? group.slow / totalSlow : null });
  return { slowCommitMs: 3, idleGap: idleGap.map(rate), queue: {
    queued: rate(queue.queued), nonQueued: rate(queue.nonQueued), first: rate(queue.first),
  } };
}
