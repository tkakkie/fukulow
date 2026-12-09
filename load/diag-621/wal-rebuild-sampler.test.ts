import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { startRebuildSampler, summarizeRebuildSamples, type RebuildSample } from './wal/wal-rebuild-sampler.ts';
import { rebuildValidity } from './wal/wal-rebuild-stats.ts';

const scan = 'building index: scanning table', sort = 'building index: sorting live tuples';
const load = 'building index: loading tuples in tree';
const pid = 42, share = 'ShareLock', accessShare = 'AccessShareLock';
const window = { startMs: 125, endMs: 1375, pid };
const sample = (epochMs: number, phase?: string, modes: string[] = [], backend = pid): RebuildSample => ({
  epochMs, queryMs: 0.25, progress: phase ? [{ pid: backend, phase }] : [],
  locks: modes.map(mode => ({ pid: backend, mode })),
});

function samplePath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rebuild-samples-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'samples.jsonl');
}

function writeSamples(path: string, samples: RebuildSample[]) {
  writeFileSync(path, samples.map(s => JSON.stringify(s)).join('\n') + '\n');
}

test('phase and lock bounds use neighboring samples or markers and allow an unobserved phase', t => {
  const path = samplePath(t);
  writeSamples(path, [
    sample(0), sample(250, scan, [share]), sample(500, scan, [share, accessShare]),
    sample(750, undefined, [share]), sample(1000, load, [share, accessShare], 99),
    { ...sample(1250, load, [share]), progress: [{ pid, phase: load, workers_planned: 2, workers_launched: 1 }] },
    sample(1500),
  ]);
  const result = summarizeRebuildSamples(path, window);
  assert.equal(result.failure, undefined);
  assert.deepEqual(result.phases?.[scan], { firstSampleMs: 250, lastSampleMs: 500, lowerMs: 250, upperMs: 625 });
  assert.deepEqual(result.phases?.[load], { firstSampleMs: 1250, lastSampleMs: 1250, lowerMs: 0, upperMs: 375 });
  assert.equal(result.phases?.[sort], 'unobserved (shorter than the sampling interval)');
  assert.deepEqual(result.locks?.[share], { firstSampleMs: 250, lastSampleMs: 1250, lowerMs: 1000, upperMs: 1250 });
  assert.deepEqual(result.locks?.[accessShare], { firstSampleMs: 500, lastSampleMs: 500, lowerMs: 0, upperMs: 500 });
  assert.equal(result.instrumentQueryMs, 1.75);
  assert.equal(result.workersPlanned, 2);
  assert.equal(result.workersLaunched, 1);
});

test('sampler reports a missing or unreadable, empty, or malformed file as INVALID', t => {
  const path = samplePath(t);
  assert.match(summarizeRebuildSamples(path, window).failure ?? '', /INVALID missing rebuild sampler output/);
  assert.match(summarizeRebuildSamples(join(path, '..'), window).failure ?? '', /INVALID unreadable rebuild sampler output/);
  writeFileSync(path, '');
  assert.match(summarizeRebuildSamples(path, window).failure ?? '', /INVALID empty rebuild sampler output/);
  writeFileSync(path, '{"epochMs":0,"queryMs":0}');
  assert.match(summarizeRebuildSamples(path, window).failure ?? '', /INVALID malformed rebuild sampler output/);
});

test('sampler must bracket the markers and run without long gaps', t => {
  const path = samplePath(t);
  const check = (series: RebuildSample[], failure: RegExp) => {
    writeSamples(path, series);
    const result = summarizeRebuildSamples(path, window);
    assert.match(result.failure ?? '', failure);
    const counts = { autovacuum_count: 0, autoanalyze_count: 0 };
    assert.equal(rebuildValidity(counts, counts, undefined, result.failure).validity, 'INVALID');
  };
  check([sample(0), sample(250, scan), sample(2251)], /INVALID.*gap of 2001 ms/);
  check([sample(150, scan), sample(1500)], /INVALID first rebuild sample.*before/);
  check([sample(0), sample(250, scan), sample(1300)], /INVALID last rebuild sample.*after/);
  check([sample(0), sample(250, scan), sample(250), sample(1500)], /INVALID.*timestamps are not increasing/);
});

test('only an in-window sample for the build backend satisfies the sampler requirement', t => {
  const path = samplePath(t), longWindow = { ...window, endMs: 2250 };
  writeSamples(path, [sample(0), sample(250, scan, [share], 99), sample(1500), sample(2500, scan, [share])]);
  const result = summarizeRebuildSamples(path, longWindow);
  assert.equal(result.failure, 'INVALID no sample shows the rebuild backend');
  const counts = { autovacuum_count: 0, autoanalyze_count: 0 };
  assert.equal(rebuildValidity(counts, counts, undefined, result.failure).validity, 'INVALID');

  writeSamples(path, [sample(0), sample(250, undefined, [share]), sample(2250), sample(2500)]);
  assert.equal(summarizeRebuildSamples(path, longWindow).failure, undefined);
});

test('a short bracketed build requires backend evidence and can miss a phase', t => {
  const path = samplePath(t);
  const shortWindow = { startMs: 125, endMs: 375, pid };
  const counts = { autovacuum_count: 0, autoanalyze_count: 0 };
  writeSamples(path, [sample(0), sample(500)]);
  const missing = summarizeRebuildSamples(path, shortWindow);
  assert.equal(missing.failure, 'INVALID no sample shows the rebuild backend');
  assert.equal(rebuildValidity(counts, counts, undefined, missing.failure).validity, 'INVALID');

  writeSamples(path, [sample(0), sample(250, scan), sample(500)]);
  const result = summarizeRebuildSamples(path, shortWindow);
  assert.equal(result.failure, undefined);
  assert.equal(rebuildValidity(counts, counts, undefined, result.failure).validity, 'VALID');
  assert.equal(result.phases?.[sort], 'unobserved (shorter than the sampling interval)');
});

test('sampler takes a first and final sample on one session and writes the durations after stopping', async t => {
  const path = samplePath(t);
  let queries = 0;
  const sampler = await startRebuildSampler('fake', 'fixture', path, async (_container, _db, _app, work) =>
    work(async sql => {
      if (sql.startsWith('SET')) return '';
      assert.match(sql, /pg_stat_progress_create_index/);
      assert.match(sql, /pg_locks/);
      return JSON.stringify(sample(250 * queries++));
    }));
  assert.equal(sampler.startupFailure, undefined);
  assert.throws(() => readFileSync(path), { code: 'ENOENT' });
  assert.equal(await sampler.stop(), undefined);
  assert.deepEqual(readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [sample(0), sample(250)]);
});

test('sampler captures session and output-write failures', async t => {
  const path = samplePath(t);
  const failed = await startRebuildSampler('fake', 'fixture', path, async () => { throw new Error('offline stub'); });
  assert.match(failed.startupFailure ?? '', /INVALID rebuild sampler session failed: offline stub/);
  assert.equal(await failed.stop(), failed.startupFailure);

  writeFileSync(path, 'already exists');
  const sampler = await startRebuildSampler('fake', 'fixture', path, async (_container, _db, _app, work) =>
    work(async () => JSON.stringify(sample(0))));
  assert.match(await sampler.stop() ?? '', /INVALID could not write rebuild sampler output/);
});
