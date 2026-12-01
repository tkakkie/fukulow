import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { report } from './report.ts';
import { rejection, result } from './test-fixture.ts';

test('both summaries retain censored L1 and L2 after a valid X 503', () => {
  const out = mkdtempSync(join(tmpdir(), 'topic-send-report-test-'));
  try {
    const rows = [1, 2, 3].flatMap(round => [result('M', round), result('TE', round, rejection())]);
    const summary = report(out, 'recorded', undefined, rows, rows, []);
    const te = summary.criteria.find(row => row.rate === 'S1' && row.arm === 'TE')!;
    for (const id of ['L1', 'L2']) {
      const row = te.criteria.find(value => value.id === id)!;
      assert.equal(row.censored, true);
      assert.equal(row.ratio, 1);
      assert.equal(row.status, 'MET');
    }
    const markdown = readFileSync(join(out, 'summary.md'), 'utf8');
    assert.match(markdown, /\| S1 \| TE \| T1 \| NOT MET \|/);
    assert.match(markdown, /\| S1 \| TE \| L1 \| MET \| 1\.0000 \| 1, 2, 3 \| censored \|/);
    assert.match(markdown, /\| S1 \| TE \| L2 \| MET \| 1\.0000 \| 1, 2, 3 \| censored \|/);
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).criteria, summary.criteria);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test('recorded attribution reports preparation outside the slot phases', () => {
  const out = mkdtempSync(join(tmpdir(), 'topic-send-report-test-'));
  const timing = (wait: number, terms: number, begin: number) =>
    Object.fromEntries(Object.entries({ preparation_wait: wait, search_terms: terms,
      pre_admission: 1, reject_dm_topics_scoped: 0, slot_hold: 10, begin })
      .map(([phase, ms]) => [phase, { count: 1, meanMs: ms, p50: ms, p95: ms, p99: ms }]));
  try {
    const rows = [
      { ...result('M', 1), timing: timing(3, 1, 4) },
      { ...result('TE', 1), timing: timing(5, 2, 3) },
    ];
    const summary = report(out, 'recorded', undefined, rows, rows, []);
    const te = summary.attribution.find(row => row.rate === 'S1' && row.x === 'TE')!;
    assert.deepEqual(te.preparationWaitMeanMs, { x: 5, reference: 3, delta: 2 });
    assert.deepEqual(te.searchTermsMeanMs, { x: 2, reference: 1, delta: 1 });
    assert.deepEqual(te.slotPhasesMeanMs, { begin: { x: 3, reference: 4, delta: -1 } });
  } finally { rmSync(out, { recursive: true, force: true }); }
});
