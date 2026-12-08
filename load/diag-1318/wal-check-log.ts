import assert from 'node:assert/strict';

export function checkpointLog(log: string, start: number, end: number, sampledThrough: number) {
  const pattern = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC) \[(\d+)\] LOG:\s+checkpoint (starting: .+|complete: .+)$/gm;
  type Checkpoint = {at: number; pid: string; line: string};
  const current: {active: Checkpoint | null} = {active: null};
  let runningAtEnd: Checkpoint | null = null, openingComplete = false;
  const lines: string[] = [];
  for (const [line, stamp, pid, event] of log.matchAll(pattern)) {
    const at = Date.parse(stamp);
    assert.ok(Number.isFinite(at), 'unreadable checkpoint log timestamp');
    if (at >= start && at <= end) lines.push(line);
    if (at > sampledThrough) continue;
    if (event.startsWith('starting:')) {
      assert.equal(current.active, null, 'overlapping checkpoint log starts');
      current.active = {at, pid, line};
    } else {
      assert.equal(current.active?.pid, pid, 'checkpoint log completion without its start');
      current.active = null;
      if (at <= start) openingComplete = true;
    }
    if (at <= end) runningAtEnd = current.active;
  }
  assert.ok(openingComplete, 'missing opening checkpoint log');
  return {lines, runningAtEnd};
}
