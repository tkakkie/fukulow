import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { runSession } from './session.ts';
import { openSwapLog, startSwapBlock } from './swap-series.ts';

test('swap logs start, periodic and end rows with shared clocks, deltas and collection time', {timeout: 3000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ed287-swap-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const swap = await openSwapLog(dir);
  let sawPeriodic!: () => void;
  const periodic = new Promise<void>(resolve => { sawPeriodic = resolve; });
  let n = 0;
  const block = {round: 2, block: 'G1', diagnostic: true, section: 'workload' as const, operation: 'edit'};
  const id = (id: string) => ({id: {value: id}, cgroup: {value: '/docker-' + id}});
  const stop = await startSwapBlock(block, 10, {app: 'a'.repeat(64), db: 'b'.repeat(64)}, true, AbortSignal.timeout(2000),
    async row => {
      await swap.save(row);
      if ('phase' in row && row.phase === 'periodic') sawPeriodic();
    }, {
      swapContainer: async container => id(container),
      readHostSwap: async () => ({pswpin: {value: ++n}, pswpout: {value: 0}, swapTotalKiB: {value: 2048}, swapFreeKiB: {value: 1024}}),
      readContainerSwap: async identity => ({...identity, swapCurrentBytes: {value: 0}, swapMaxBytes: {value: 'max'}, pgmajfault: {value: n * 4}}),
    });
  await periodic;
  await stop();
  const bytes = await readFile(join(dir, 'swap.jsonl'));
  const rows = bytes.toString().trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.phase), ['start', 'periodic', 'end']);
  assert.deepEqual(rows.map(row => row.host.pswpinDeltaPages.value), [null, 1, 1]);
  assert.deepEqual(rows.map(row => row.db.pgmajfaultDelta.value), [null, 4, 4]);
  for (const row of rows) {
    assert.equal(row.label, 'RECORD ONLY');
    for (const [key, value] of Object.entries(block)) assert.equal(row[key], value);
    assert.ok(row.started >= row.scheduled && row.finished >= row.started);
    assert.equal(row.atMs, performance.timeOrigin + row.started);
    assert.equal(row.collectorMs, row.finished - row.started);
  }
  assert.deepEqual(await swap.seal(), {swapSha256: sha256(bytes)});
});

test('the session seal includes swap.jsonl even when the run stops before the first block', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ed287-session-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const out = join(dir, 'run');
  const error = new Error('stopped before stack setup');
  await assert.rejects(runSession({out, scratch: dir, signal: new AbortController().signal, mode: 'rehearsal',
    pins: {harness: '', revision: '', patchHash: '', app: '', platform: '', smoke: true},
    guard: async () => { throw error; }, verifyEnd: () => {}}), error);
  const seal = JSON.parse(await readFile(join(out, 'seal.json'), 'utf8'));
  assert.equal(seal.complete, false);
  assert.equal(seal.swapSha256, sha256(await readFile(join(out, 'swap.jsonl'))));
});
