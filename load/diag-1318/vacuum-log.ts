import assert from 'node:assert/strict';
import { count } from './counters.ts';

type Vacuum = {relation: string; start: number; end: number; durationMs: number; indexScans: number; scanned: number; frozen: number};
export const markSql = (edge: 'BEGIN' | 'END', marker: string) => {
  assert.match(marker, /^[a-f0-9]{32}$/);
  return `DO $$ BEGIN RAISE LOG 'STAGE_W_${edge}_${marker}'; END $$;`;
};

export function vacuumLog(log: string, marker: string, database: string, start: number, end: number,
  sampled = {start, end}) {
  const entries = [...log.matchAll(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC) \[\d+\] \w+:\s*(.*(?:\n\t[^\n]*)*)/gm)]
    .map(([, stamp, text]) => ({at: Date.parse(stamp), text}));
  const edge = (name: string) => {
    const found = entries.filter(row => row.text === `STAGE_W_${name}_${marker}`);
    assert.equal(found.length, 1, `missing or duplicate PostgreSQL ${name} log marker`);
    return found[0].at;
  };
  const begin = edge('BEGIN'), finish = edge('END');
  assert.ok(begin <= Math.min(start, sampled.start) && finish >= Math.max(end, sampled.end), 'vacuum log does not bracket the window');
  const vacuums: Vacuum[] = [];
  let completed = 0;
  for (const {at, text} of entries) {
    if (at < begin || !/^automatic (?:aggressive )?(?:vacuum|analyze)\b/.test(text)) continue;
    const relation = /^automatic (?:aggressive )?(?:vacuum|analyze)(?: to prevent wraparound)? of table "([^"]+)"/.exec(text)?.[1];
    assert.ok(relation, 'unreadable maintenance log');
    const durationMs = 1000 * Number(/elapsed: (\d+(?:\.\d+)?) s/.exec(text)?.[1]);
    assert.ok(Number.isFinite(durationMs), 'missing vacuum or analyze duration');
    const started = at - durationMs;
    const termVacuum = !text.startsWith('automatic analyze') && relation === `${database}.public.message_search_terms`;
    if (termVacuum && at > sampled.start && at <= sampled.end) completed++;
    if (started >= end || at < start) continue;
    assert.ok(!text.includes('to prevent wraparound'), 'anti-wraparound vacuum overlapped the window');
    assert.ok(!/\.(?:pg_catalog|information_schema)\./.test(relation), 'catalog autovacuum overlapped the window');
    if (termVacuum) {
      const metric = (name: string, pattern: RegExp) => count(Number(pattern.exec(text)?.[1]), name);
      vacuums.push({relation, start: started, end: at, durationMs, indexScans: metric('index scans', /index scans: (\d+)/),
        scanned: metric('pages scanned', /pages: [^\n]* (\d+) scanned/),
        frozen: metric('pages frozen', /frozen: (\d+) pages/)});
    }
  }
  let cursor = start, covered = 0;
  for (const vacuum of vacuums.toSorted((a, b) => a.start - b.start)) {
    const left = Math.max(cursor, vacuum.start), right = Math.min(end, vacuum.end);
    covered += Math.max(0, right - left);
    cursor = Math.max(cursor, right);
  }
  return {vacuums, completed, duty: covered / (end - start), indexScans: vacuums.map(row => row.indexScans)};
}
