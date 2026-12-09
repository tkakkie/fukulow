import assert from 'node:assert/strict';

const openingMarker = (marker: string) => `WAL_CHECK_OPENING_${marker}`;

export function openingCheckpointSql(marker: string) {
  assert.match(marker, /^[a-f0-9]{32}$/);
  return `DO $$ BEGIN RAISE LOG '${openingMarker(marker)}'; END $$;`;
}

export function checkpointLog(log: string, marker: string, start: number, end: number, sampledThrough: number) {
  const pattern = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC) \[(\d+)\] LOG:\s+(checkpoint (?:starting: .+|complete: .+)|WAL_CHECK_OPENING_[a-f0-9]{32})$/gm;
  type Checkpoint = {at: number; pid: string; line: string};
  const current: {active: Checkpoint | null} = {active: null};
  let runningAtEnd: Checkpoint | null = null, openingComplete = false;
  let openingMarked = false, openingStarted = false;
  const lines: string[] = [];
  for (const [line, stamp, pid, event] of log.matchAll(pattern)) {
    const at = Date.parse(stamp);
    assert.ok(Number.isFinite(at), 'unreadable checkpoint log timestamp');
    if (event === openingMarker(marker)) {
      assert.ok(!openingMarked && at <= start, 'duplicate or late opening checkpoint marker');
      openingMarked = true;
    }
    if (!event.startsWith('checkpoint ')) continue;
    if (at >= start && at <= end) lines.push(line);
    if (at > sampledThrough) continue;
    if (event.startsWith('checkpoint starting:')) {
      assert.equal(current.active, null, 'overlapping checkpoint log starts');
      current.active = {at, pid, line};
      openingStarted = openingMarked && /\bforce\b/.test(event) && /\bwait\b/.test(event);
    } else {
      assert.equal(current.active?.pid, pid, 'checkpoint log completion without its start');
      current.active = null;
      if (openingStarted && at <= start) openingComplete = true;
    }
    if (at <= end) runningAtEnd = current.active;
  }
  assert.ok(openingComplete, 'missing opening checkpoint log');
  return {lines, runningAtEnd};
}
