import assert from 'node:assert/strict';
import test from 'node:test';
import { vacuumLog } from './vacuum-log.ts';

const token = '0'.repeat(32);
const date = (seconds: string) => `2026-12-07 12:00:${seconds}.000 UTC [5] LOG:  `;
const begin = date('00') + 'STAGE_W_BEGIN_' + token;
const finish = date('25') + 'STAGE_W_END_' + token;
const start = Date.parse('2026-12-07T12:00:05Z');
const end = start + 10_000;
const vacuum = (sec: string, duration: number, relation = 'clone.public.message_search_terms', type = '') =>
  `${date(sec)}automatic ${type}vacuum of table "${relation}": index scans: 0
\tpages: 0 removed, 20 remain, 12 scanned (60.00% of total)
\tfrozen: 8 pages from table (40.00% of total) had 9 tuples frozen
\tsystem usage: CPU: user: 0.00 s, system: 0.00 s, elapsed: ${duration} s`;
const parse = (...middle: string[]) => vacuumLog([begin, ...middle, finish].join('\n'), token, 'clone', start, end);

test('vacuum logs provide count, scans, frozen pages and clipped union of overlap', () => {
  const report = parse(vacuum('06', 2), vacuum('17', 5), vacuum('19', 3));
  assert.equal(report.duty, 0.4);
  assert.deepEqual(report.indexScans, [0, 0]);
  assert.deepEqual(report.vacuums.map(v => [v.scanned, v.frozen, v.durationMs]), [[12, 8, 2000], [12, 8, 5000]]);
  assert.equal(parse().duty, 0);
});

test('maintenance logs reject wraparound, catalog overlap, missing coverage or missing fields', () => {
  assert.throws(() => parse(vacuum('17', 5, 'postgres.pg_catalog.pg_statistic')), /catalog autovacuum/);
  for (const type of ['', 'aggressive ']) {
    const wraparound = (sec: string, duration: number) => vacuum(sec, duration, undefined, type)
      .replace('vacuum of table', 'vacuum to prevent wraparound of table');
    assert.throws(() => parse(wraparound('17', 5)), /anti-wraparound/);
    assert.doesNotThrow(() => parse(wraparound('18', 1)));
  }
  assert.throws(() => parse(vacuum('17', 5).replace('index scans:', 'invalid:')), /index scans/);
  assert.throws(() => vacuumLog(begin, token, 'clone', start, end), /missing/);
  assert.doesNotThrow(() => parse(vacuum('18', 1, 'postgres.pg_catalog.pg_class')));
});

test('autovacuum completion count uses the actual sample times while duty uses the Send window', () => {
  const log = [begin, vacuum('04', 1), vacuum('16', 0.5), vacuum('17', 5), finish].join('\n');
  const report = vacuumLog(log, token, 'clone', start, end, {start: start - 2000, end: end + 1500});
  assert.equal(report.completed, 2);
  assert.equal(report.duty, 0.3);
});
