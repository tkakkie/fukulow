import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { epoch, generate } from './seed.ts';

test('frozen generator has full-history rows, including the 180-day boundary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-fixture-test-'));
  try {
    const path = join(dir, 'seed.tsv');
    const stats = generate(path, 1000);
    const dates = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => Date.parse(line.split('\t')[7]));
    const cutoff = epoch - 180 * 86400000;
    assert.equal(stats.old, dates.filter(date => date < cutoff).length);
    assert.ok(Number(stats.old) >= 100);
    assert.ok(dates.includes(cutoff));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
