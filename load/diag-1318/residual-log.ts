import assert from 'node:assert/strict';

export function checkpointPhases(log: string, opened: number, closed: number) {
  const checkpoints: {start: number; writeStart: number; writeEnd: number; syncStart: number; syncEnd: number; end: number}[] = [];
  let active: {at: number; pid: string} | undefined;
  const lines = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC) \[(\d+)\] LOG:\s+checkpoint (starting|complete): (.+)$/gm;
  for (const [, stamp, pid, phase, text] of log.matchAll(lines)) {
    const at = Date.parse(stamp);
    assert.ok(Number.isFinite(at), 'unreadable checkpoint timestamp');
    if (at > closed) break;
    if (phase === 'starting') {
      assert.equal(active, undefined, 'overlapping checkpoint starts');
      active = {at, pid};
      continue;
    }
    assert.ok(active && active.pid === pid && active.at <= at, 'checkpoint completion without its start');
    if (at >= opened) {
      const times = /write=([\d.]+) s, sync=([\d.]+) s, total=([\d.]+) s;/.exec(text);
      assert.ok(times, 'missing checkpoint phase durations');
      const [writeMs, syncMs, totalMs] = times.slice(1).map(s => Math.round(Number(s) * 1000));
      assert.ok(writeMs + syncMs <= totalMs + 2 && Math.abs(at - active.at - totalMs) <= 1000, 'invalid checkpoint timing');
      // The log gives durations, with setup and finalization outside write/sync.
      // Keep only the conservative interiors across possible placements of that extra time.
      const writeStart = Math.max(active.at, at - writeMs - syncMs) + 2;
      const writeEnd = Math.min(active.at + writeMs, at - syncMs) - 2;
      const syncStart = Math.max(active.at + writeMs, at - syncMs) + 2;
      const syncEnd = Math.min(active.at + writeMs + syncMs, at) - 2;
      checkpoints.push({start: active.at, writeStart, writeEnd, syncStart, syncEnd, end: at});
    }
    active = undefined;
  }
  assert.equal(active, undefined, 'checkpoint still running at the last residual sample');
  return checkpoints;
}

export function visibilityWork(log: string, database: string, begin: number) {
  const results: {pid: number; start: number; end: number; allVisible: number; allFrozen: number}[] = [];
  const lines = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC) \[(\d+)\] LOG:\s+(automatic (?:aggressive )?vacuum [^\n]+(?:\n\t[^\n]*)*)/gm;
  for (const [, stamp, pid, message] of log.matchAll(lines)) {
    const end = Date.parse(stamp);
    if (end < begin || !message.includes(`"${database}.public.message_search_terms"`)) continue;
    const elapsed = /elapsed: ([\d.]+) s/.exec(message);
    const pages = /visibility map: (\d+) pages set all-visible, (\d+) pages set all-frozen/.exec(message);
    assert.ok(elapsed && pages, 'missing term vacuum visibility-map summary');
    results.push({pid: Number(pid), start: end - Math.round(Number(elapsed[1]) * 1000), end,
      allVisible: Number(pages[1]), allFrozen: Number(pages[2])});
  }
  return results;
}
