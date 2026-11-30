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
